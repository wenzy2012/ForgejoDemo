const fs = require("fs");
const path = require("path");

const DB_PATH = path.join(__dirname, "..", "data", "submissions.json");

function ensureDbFile() {
  if (!fs.existsSync(DB_PATH)) {
    fs.writeFileSync(DB_PATH, JSON.stringify([], null, 2), "utf-8");
  }
}

function readSubmissions() {
  ensureDbFile();
  const content = fs.readFileSync(DB_PATH, "utf-8");
  return JSON.parse(content);
}

function writeSubmissions(data) {
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), "utf-8");
}

module.exports = {
  readSubmissions,
  writeSubmissions,
};
