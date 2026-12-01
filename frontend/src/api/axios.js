// Shared backend client (base URL, auth token, 401 handling).
// Kept as a module so existing `import api from "./axios"` calls keep working.
import apiClient from "../services/apiClient";

export default apiClient;
const api = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || "/api",
  headers: { "Content-Type": "application/json" },
});

api.interceptors.request.use((config) => {
  const token = localStorage.getItem("token");
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

export default api;
