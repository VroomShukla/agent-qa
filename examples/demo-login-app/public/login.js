const form = document.getElementById("login-form");
const status = document.getElementById("status");

form?.addEventListener("submit", (event) => {
  event.preventDefault();
  status.textContent = "Authentication is not configured in this demo.";
});
