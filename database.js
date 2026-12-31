
const API_URL = process.env.DB_API_URL;
const API_SECRET = process.env.DB_API_SECRET;

export async function dbRequest(action, data = {}) {
  if (!API_URL || !API_SECRET) {
    throw new Error("Database API configuration is missing.");
  }

  const response = await fetch(API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${API_SECRET}`
    },
    body: JSON.stringify({
      action,
      ...data
    })
  });

  const result = await response.json();

  if (!response.ok || !result.success) {
    throw new Error(result.message || "Database API request failed.");
  }

  return result;
}

export default dbRequest;
