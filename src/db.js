import mongoose from "mongoose";
import { config } from "./config.js";

/** Token balances live in MongoDB. Without MONGODB_URI the API runs with no charging. */
export const tokensEnabled = () => Boolean(config.mongoUri);

export async function connectDB() {
  if (!tokensEnabled()) {
    console.warn("MONGODB_URI is not set: token charging is DISABLED, every generation is free.");
    return;
  }
  mongoose.set("autoIndex", process.env.NODE_ENV !== "production");
  await mongoose.connect(config.mongoUri);
  console.log(`MongoDB connected ("${mongoose.connection.name}")`);
}

export async function disconnectDB() {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
}
