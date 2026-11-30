import "dotenv/config"
import { MongoClient } from "mongodb"

const uri = process.env.MONGODB_URI

if (!uri) {
  throw new Error("MONGODB_URI is missing. Add it to wedplan-server/.env")
}

export const client = new MongoClient(uri)
export const db = client.db("wedplan")

/** Opens the connection once at boot so a bad URI fails fast. */
export async function connectToMongoDB() {
  await client.connect()
  await client.db("wedplan").command({ ping: 1 })
  console.log("Connected to MongoDB (wedplan)")
  return client
}