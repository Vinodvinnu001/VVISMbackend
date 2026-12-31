
import express from "express";
import cors from "cors";
import multer from "multer";
import nodemailer from "nodemailer";
import dotenv from "dotenv";
import { v2 as cloudinary } from "cloudinary";
import streamifier from "streamifier";
import jwt from "jsonwebtoken";
import Razorpay from "razorpay";
import crypto from "crypto";
import dbRequest from "./database.js";

dotenv.config();
const app = express();
app.use(cors());
app.use(express.json());

// Fixed certificate verification fee: ₹1,500 = 150000 paise.
const CERTIFICATE_AMOUNT = 150000;
const CERTIFICATE_CURRENCY = "INR";

const razorpay =
  process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET
    ? new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID,
        key_secret: process.env.RAZORPAY_KEY_SECRET,
      })
    : null;

// Cloudinary configuration
cloudinary.config({
  cloud_name: process.env.CLOUD_NAME,
  api_key: process.env.CLOUD_API_KEY,
  api_secret: process.env.CLOUD_API_SECRET,
});

// Multer setup
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = [
      "application/pdf",
      "application/zip",
      "application/x-zip-compressed",
      "application/octet-stream",
    ];

    const validExtension = /\.(pdf|zip)$/i.test(file.originalname || "");
    if (validExtension && allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Only PDF and ZIP files are allowed."));
    }
  },
});

// Email configuration
const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);

async function sendPendingEmails(paymentId) {
  const request = db.prepare(
    "SELECT * FROM certificate_requests WHERE payment_id = ?"
  ).get(paymentId);

  if (!request) {
    throw new Error("Certificate request not found.");
  }

  const s = {
    studentName: escapeHtml(request.student_name),
    regNumber: escapeHtml(request.reg_number),
    course: escapeHtml(request.course),
    batch: escapeHtml(request.batch),
    applicantName: escapeHtml(request.applicant_name),
    email: escapeHtml(request.email),
    phone: escapeHtml(request.phone),
    message: escapeHtml(request.message),
    paymentId: escapeHtml(request.payment_id),
    orderId: escapeHtml(request.order_id),
    fileUrl: escapeHtml(request.file_url),
  };

  const results = {};

  if (request.admin_email_status !== "sent") {
    try {
      await transporter.sendMail({
        from: `"Student Certificate Verification" <${process.env.EMAIL_USER}>`,
        to: "eduverify@vishwavishwani.ac.in",
        subject: `Certificate Verification - ${s.applicantName}`,
        html: `
          <h3>New Certificate Verification Request</h3>
          <p>Student: ${s.studentName}</p>
          <p>Registration: ${s.regNumber}</p>
          <p>Course: ${s.course}</p>
          <p>Batch: ${s.batch}</p>
          <p>Applicant: ${s.applicantName}</p>
          <p>Email: ${s.email}</p>
          <p>Phone: ${s.phone}</p>
          <p>Message: ${s.message}</p>
          <p>Payment: ₹${request.amount / 100}</p>
          <p>Payment ID: ${s.paymentId}</p>
          <p>Order ID: ${s.orderId}</p>
          <a href="${s.fileUrl}">View Certificate</a>
        `,
      });

      db.prepare(`
        UPDATE certificate_requests
        SET admin_email_status = 'sent'
        WHERE payment_id = ?
      `).run(paymentId);

      results.admin = "sent";
    } catch (error) {
      console.error("ADMIN EMAIL ERROR:", error);
      results.admin = "pending";
    }
  } else {
    results.admin = "already sent";
  }

  if (request.applicant_email_status !== "sent") {
    try {
      await transporter.sendMail({
        from: `"Vishwa Vishwani Institute" <${process.env.EMAIL_USER}>`,
        to: request.email,
        subject: "Certificate Verification Request Received",
        html: `
          <p>Dear ${s.applicantName},</p>
          <p>Your certificate verification request for
          ${s.studentName} has been received.</p>
          <p>Verification fee: ₹${request.amount / 100}</p>
          <p>Payment ID: ${s.paymentId}</p>
          <p>Our team will review your request.</p>
          <p>Regards,<br>
          Vishwa Vishwani Institute of Systems and Management</p>
        `,
      });

      db.prepare(`
        UPDATE certificate_requests
        SET applicant_email_status = 'sent'
        WHERE payment_id = ?
      `).run(paymentId);

      results.applicant = "sent";
    } catch (error) {
      console.error("APPLICANT EMAIL ERROR:", error);
      results.applicant = "pending";
    }
  } else {
    results.applicant = "already sent";
  }

  return results;
}

function safeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function verifyRazorpaySignature(orderId, paymentId, signature) {
  if (!process.env.RAZORPAY_KEY_SECRET || !orderId || !paymentId || !signature) {
    return false;
  }

  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

  try {
    const expectedBuffer = Buffer.from(expected, "hex");
    const receivedBuffer = Buffer.from(signature, "hex");

    return (
      expectedBuffer.length === receivedBuffer.length &&
      crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
    );
  } catch {
    return false;
  }
}


// Create Razorpay order
app.post("/create-order", async (req, res) => {
  try {
    if (!razorpay) {
      return res.status(500).json({
        success: false,
        message: "Payment gateway is not configured on the server.",
      });
    }

    const receipt = `cert_${Date.now()}`;

    const order = await razorpay.orders.create({
      amount: CERTIFICATE_AMOUNT,
      currency: CERTIFICATE_CURRENCY,
      receipt,
      notes: {
        purpose: "Student Certificate Verification",
        fee_rupees: "1500",
      },
    });

    console.log("RAZORPAY ORDER CREATED:", {
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
    });

    return res.status(200).json({
      success: true,
      keyId: process.env.RAZORPAY_KEY_ID,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
    });

  } catch (error) {
    console.error("RAZORPAY CREATE ORDER ERROR:", {
      message: error.message,
      statusCode: error.statusCode,
      error: error.error,
    });

    return res.status(500).json({
      success: false,
      message: "Unable to create payment order.",
    });
  }
});


// Submit certificate after payment verification
app.post("/send-mail", (req, res) => {
  upload.single("file")(req, res, async (uploadError) => {
  let currentStage = "Request received";

    try {
      if (uploadError) {
        console.error("MULTER ERROR:", uploadError);

        return res.status(400).json({
          success: false,
          message: uploadError.message,
        });
      }

      console.log("SEND MAIL API CALLED");
      console.log("Content Type:", req.headers["content-type"]);
      console.log("File Received:", Boolean(req.file));

      const body = req.body || {};

      const {
        studentName,
        regNumber,
        course,
        batch,
        applicantName,
        email,
        phone,
        message,
        razorpay_payment_id,
        razorpay_order_id,
        razorpay_signature,
      } = body;

      const requiredFields = {
        studentName,
        regNumber,
        course,
        batch,
        applicantName,
        email,
        phone,
        message,
      };

      const missingFields = Object.entries(requiredFields)
        .filter(([, value]) => !safeString(value))
        .map(([key]) => key);

      if (missingFields.length) {
        return res.status(400).json({
          success: false,
          message: "Please provide all required certificate verification details.",
          missingFields,
        });
      }

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(safeString(email))) {
        return res.status(400).json({
          success: false,
          message: "Please provide a valid email address.",
        });
      }

      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: "Please attach a PDF or ZIP certificate file.",
        });
      }

      // Verify Razorpay signature
      currentStage = "Razorpay signature verification";

      if (
        !verifyRazorpaySignature(
          razorpay_order_id,
          razorpay_payment_id,
          razorpay_signature
        )
      ) {
        return res.status(400).json({
          success: false,
          message: "Payment verification failed. The certificate request was not submitted.",
        });
      }

      if (!razorpay) {
        return res.status(500).json({
          success: false,
          message: "Payment gateway is not configured on the server.",
        });
      }

      // Verify payment directly with Razorpay
      currentStage = "Razorpay payment status verification";

      const payment = await razorpay.payments.fetch(razorpay_payment_id);

      if (
        payment.order_id !== razorpay_order_id ||
        Number(payment.amount) !== CERTIFICATE_AMOUNT ||
        payment.currency !== CERTIFICATE_CURRENCY ||
        payment.status !== "captured"
      ) {
        return res.status(400).json({
          success: false,
          message: "Payment is not captured or does not match the certificate verification fee. Your request was not submitted.",
          paymentStatus: payment.status,
        });
      }

      // Upload certificate to Cloudinary
      currentStage = "Cloudinary upload";
      console.log("Uploading certificate to Cloudinary...");

      const cloudinaryResult = await new Promise((resolve, reject) => {
        const uploadStream = cloudinary.uploader.upload_stream(
          {
            folder: "student_certificates",
            resource_type: "raw",
          },
          (error, result) => {
            if (error) return reject(error);
            resolve(result);
          }
        );

        streamifier.createReadStream(req.file.buffer).pipe(uploadStream);
      });

      const fileUrl = cloudinaryResult.secure_url;
      console.log("Cloudinary upload successful:", fileUrl);

      const s = {
        studentName: escapeHtml(studentName),
        regNumber: escapeHtml(regNumber),
        course: escapeHtml(course),
        batch: escapeHtml(batch),
        applicantName: escapeHtml(applicantName),
        email: escapeHtml(email),
        phone: escapeHtml(phone),
        message: escapeHtml(message),
        paymentId: escapeHtml(razorpay_payment_id),
        orderId: escapeHtml(razorpay_order_id),
        fileUrl: escapeHtml(fileUrl),
      };

      currentStage = "Saving certificate request";

      await dbRequest("save", {
        payment_id: razorpay_payment_id,
        order_id: razorpay_order_id,
        student_name: safeString(studentName),
        reg_number: safeString(regNumber),
        course: safeString(course),
        batch: safeString(batch),
        applicant_name: safeString(applicantName),
        email: safeString(email),
        phone: safeString(phone),
        message: safeString(message),
        file_url: fileUrl,
        amount: payment.amount
      });

      // Admin email
      currentStage = "Admin email sending";

      const adminMailOptions = {
        from: `"Student Certificate Verification" <${process.env.EMAIL_USER}>`,
        to: "eduverify@vishwavishwani.ac.in",
        subject: `Student Certificate Verification from ${s.applicantName}`,
        html: `
          <p>Hello Vishwa Vishwani Team,</p>
          <p>Please check the Student Certificate Verification details submitted by <b>${s.applicantName}</b>.</p>

          <table border="1" cellspacing="0" cellpadding="8">
            <tr><th>Student Name</th><td>${s.studentName}</td></tr>
            <tr><th>Registration Number</th><td>${s.regNumber}</td></tr>
            <tr><th>Course</th><td>${s.course}</td></tr>
            <tr><th>Batch</th><td>${s.batch}</td></tr>
            <tr><th>Applicant Name</th><td>${s.applicantName}</td></tr>
            <tr><th>Email</th><td>${s.email}</td></tr>
            <tr><th>Phone</th><td>${s.phone}</td></tr>
            <tr><th>Message</th><td>${s.message}</td></tr>
            <tr><th>Verification Fee</th><td>₹1,500</td></tr>
            <tr><th>Payment ID</th><td>${s.paymentId}</td></tr>
            <tr><th>Order ID</th><td>${s.orderId}</td></tr>
            <tr><th>Payment Status</th><td>Captured</td></tr>
            <tr>
              <th>Attachment</th>
              <td>
                <a href="${s.fileUrl}" target="_blank" rel="noopener">
                  View Certificate
                </a>
              </td>
            </tr>
          </table>

          <br>
          <p>Best regards,</p>
          <b>Vishwa Vishwani Institute of Systems and Management</b>
        `,
      };

      await transporter.sendMail(adminMailOptions);

      console.log("Admin email sent successfully");

      await dbRequest("update-email", {
        type: "admin",
        status: "sent",
        payment_id: razorpay_payment_id
      });

      // Applicant confirmation email
      currentStage = "Applicant email sending";

      const applicantMailOptions = {
        from: `"Vishwa Vishwani Institute of Systems and Management" <${process.env.EMAIL_USER}>`,
        to: safeString(email),
        subject: "Certificate Verification Request Received",
        html: `
          <p>Dear <b>${s.applicantName}</b>,</p>

          <p>
            Thank you for submitting your certificate verification request
            for <b>${s.studentName}</b>.
          </p>

          <p>
            We have received your details and payment successfully.
            Our verification team will review your request and get back to you shortly.
          </p>

          <p><b>Submitted Details:</b></p>

          <ul>
            <li>Student Name: ${s.studentName}</li>
            <li>Registration Number: ${s.regNumber}</li>
            <li>Course: ${s.course}</li>
            <li>Batch: ${s.batch}</li>
            <li>Verification Fee: ₹1,500</li>
            <li>Payment ID: <b>${s.paymentId}</b></li>
          </ul>

          <p>Our team will respond within 2–3 working days.</p>

          <p>Thank you for reaching out to <b>Vishwa Vishwani</b>.</p>

          <p>
            Best regards,<br>
            <b>Vishwa Vishwani Institute of Systems and Management</b>
          </p>
        `,
      };

      await transporter.sendMail(applicantMailOptions);

      console.log("Applicant email sent successfully:", email);

      await dbRequest("update-email", {
        type: "applicant",
        status: "sent",
        payment_id: razorpay_payment_id
      });

      return res.status(200).json({
        success: true,
        message: "Certificate verification request submitted successfully.",
        paymentId: razorpay_payment_id,
        paymentStatus: "captured",
        adminEmailSent: true,
        applicantEmailSent: true,
      });

    } catch (error) {
      console.error("CERTIFICATE VERIFICATION ERROR:", {
        stage: currentStage,
        message: error.message,
        code: error.code,
        name: error.name,
        response: error.response,
        responseCode: error.responseCode,
        stack: error.stack,
      });

      return res.status(500).json({
        success: false,
        stage: currentStage,
        message:
          currentStage.includes("Razorpay")
            ? "Unable to verify the payment at this time. Please contact the institute with your payment ID."
            : "Your payment may be successful, but the certificate request could not be completed. Please contact the institute with your payment ID.",
        paymentId: req.body?.razorpay_payment_id || null,
        code: error.code || "UNKNOWN",
      });
    }
  });
});


app.post("/retry-certificate-emails/:paymentId", async (req, res) => {
  try {
    const paymentId = safeString(req.params.paymentId);

    const result = await dbRequest("get", {
      payment_id: paymentId
    });

    const record = result.record;

    if (!record) {
      return res.status(404).json({
        success: false,
        message: "Certificate request not found.",
      });
    }

    const emailResults = await sendPendingEmails(paymentId);

    const updated = db.prepare(
      "SELECT * FROM certificate_requests WHERE payment_id = ?"
    ).get(paymentId);

    const complete =
      updated.admin_email_status === "sent" &&
      updated.applicant_email_status === "sent";

    return res.json({
      success: complete,
      paymentId,
      emailResults,
      adminEmailStatus: updated.admin_email_status,
      applicantEmailStatus: updated.applicant_email_status,
    });

  } catch (error) {
    console.error("EMAIL RETRY ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to retry emails.",
    });
  }
});



// Existing placement report email route
app.post("/send-brochure-link", async (req, res) => {
  try {
    const { name, email, mobile, reportType } = req.body;

    if (!name || !email || !mobile) {
      return res.status(400).json({ success: false });
    }

    const reports = {
      "2024-26": "https://drive.google.com/uc?export=download&id=1IYt31686fGNozt71ndnHevlMvka-gBZ6",
      "2023-25": "https://drive.google.com/uc?export=download&id=1z41i-F0KOe8qORQKY03WK5lBFFtEw7ku",
    };

    const downloadLink = reports[reportType];

    if (!downloadLink) {
      return res.status(400).json({
        success: false,
        message: "Invalid report type",
      });
    }

    const token = jwt.sign(
      { email, name, mobile, downloadLink },
      process.env.JWT_SECRET,
      { expiresIn: "10m" }
    );

    const verifyLink = `https://vishwavishwani.ac.in/pgdm/verify-brochure?token=${token}`;

    await transporter.sendMail({
      from: `"Vishwa Vishwani" <${process.env.EMAIL_USER}>`,
      to: email,
      subject: `Download ${reportType} Placement Report`,
      html: `
        <h3>Hello ${escapeHtml(name)},</h3>
        <p>You requested <b>${escapeHtml(reportType)} Placement Report</b>.</p>
        <p>Click below to verify and download:</p>
        <a href="${verifyLink}" style="padding:10px 20px;background:#0d6efd;color:#fff;text-decoration:none;">
          Verify &amp; Download
        </a>
        <p>This link expires in 10 minutes.</p>
      `,
    });

    await transporter.sendMail({
      from: `"Brochure Enquiry" <${process.env.EMAIL_USER}>`,
      to: "website@vishwavishwani.ac.in",
      subject: "New Placement Report Request",
      html: `
        <h3>New Report Request</h3>
        <table border="1" cellpadding="8" cellspacing="0">
          <tr><th>Name</th><td>${escapeHtml(name)}</td></tr>
          <tr><th>Email</th><td>${escapeHtml(email)}</td></tr>
          <tr><th>Mobile</th><td>${escapeHtml(mobile)}</td></tr>
          <tr><th>Report</th><td>${escapeHtml(reportType)}</td></tr>
          <tr><th>Time</th><td>${new Date().toLocaleString()}</td></tr>
        </table>
      `,
    });

    res.json({ success: true });

  } catch (error) {
    console.error("ERROR:", error);
    res.status(500).json({ success: false });
  }
});

app.get("/verify-brochure", (req, res) => {
  const { token } = req.query;

  try {
    jwt.verify(token, process.env.JWT_SECRET);

    return res.redirect(
      `https://vishwavishwani.ac.in/pgdm/download-brochure?token=${encodeURIComponent(token)}`
    );

  } catch {
    return res.status(400).send("Invalid or expired link");
  }
});

app.get("/get-brochure", (req, res) => {
  const { token } = req.query;

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    res.json({ url: decoded.downloadLink });

  } catch {
    res.status(403).json({
      message: "Unauthorized or expired link",
    });
  }
});

// Default route
app.get("/", (req, res) => {
  res.send("Student Verification Backend Running (Cloudinary + Razorpay Enabled)");
});

// Start server locally; Vercel handles production serverless execution
if (process.env.NODE_ENV !== "production") {
  app.listen(process.env.PORT || 5000, () => {
    console.log(`Server running on port ${process.env.PORT || 5000}`);
  });
}

export default app;
