const mongoose = require("mongoose");

/**
 * Ensures the connected database matches EXPECTED_DB_NAME when configured.
 */
const verifyDatabaseName = (actualDbName, expectedDbName = process.env.EXPECTED_DB_NAME) => {
  const expected = typeof expectedDbName === "string" ? expectedDbName.trim() : "";
  if (expected && actualDbName !== expected) {
    throw new Error(
      `Connected MongoDB database "${actualDbName || "unknown"}" does not match EXPECTED_DB_NAME "${expected}"`
    );
  }
  return actualDbName;
};

const connectDB = async ({
  connect = mongoose.connect.bind(mongoose),
  disconnect = mongoose.disconnect.bind(mongoose),
  exit = process.exit.bind(process),
} = {}) => {
  try {
    const conn = await connect(process.env.MONGO_URI);
    const dbName = conn?.connection?.name || "";
    try {
      verifyDatabaseName(dbName);
    } catch (verifyErr) {
      try {
        await disconnect();
      } catch {
        // Ignore cleanup failure while aborting mismatched startup.
      }
      throw verifyErr;
    }
    console.log(`MongoDB Connected: database=${dbName || "default"}`);
    return conn;
  } catch (error) {
    console.error(`MongoDB startup error: ${error.message}`);
    exit(1);
    return null;
  }
};

module.exports = connectDB;
module.exports.connectDB = connectDB;
module.exports.verifyDatabaseName = verifyDatabaseName;
