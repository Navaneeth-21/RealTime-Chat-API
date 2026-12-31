// test-multiuser.ts
// This test file involves multiple users connecting to the server, joining the same room, and sending messages to test the multi-user functionality and Redis pub/sub integration.

import "dotenv/config";
import axios from "axios";
import { io, Socket } from "socket.io-client";

// Settings come from .env, so that no passwords end up in git:
//   TEST_SERVER_URL  the API to test (default http://localhost:3000)
//   TEST_ROOM_ID     a public room that exists in your database
//   TEST_USERS       registered users, as email:password,email:password
const SERVER_URL = process.env.TEST_SERVER_URL || "http://localhost:3000";
const ROOM_ID = process.env.TEST_ROOM_ID || "";
const USERS = (process.env.TEST_USERS || "").split(",").filter(Boolean).map((entry) => {
  const [email, ...password] = entry.trim().split(":");
  return { email, password: password.join(":") };
});

if (!ROOM_ID || USERS.length < 2) {
  console.error("Set TEST_ROOM_ID and at least two TEST_USERS in .env. See .env.example.");
  process.exit(1);
}

// Helper to acquire JWT token for a user
async function getToken(user: { email: string; password: string }) {
  const res = await axios.post(`${SERVER_URL}/auth/login`, user);
  return res.data.token;
}

// Main test runner
async function runTest() {
  console.log("🔑 Acquiring tokens...");
  const tokens = await Promise.all(USERS.map(getToken));
  console.log("✅ Tokens acquired");

  console.log("Connecting sockets...");
  const sockets: Socket[] = tokens.map((token, idx) => {
    const socket = io(SERVER_URL, {
      auth: { token: `Bearer ${token}` },
      transports: ["websocket"],
    });

    const username = USERS[idx].email.split("@")[0];

    socket.on("connect", () => console.log(`✅ Connected: ${socket.id} (${username})`));
    socket.on("connect_error", (err) => console.log(`❌ Connect error (${username}):`, err.message));

    socket.on("room_history", (history) => console.log(`📜 Room history for ${username}:`, history));
    socket.on("user_joined", (data) => console.log(`➡️ User joined room ${data.roomId}:`, data.user.username));
    socket.on("user_left", (data) => console.log(`⬅️ User left room ${data.roomId}:`, data.user.username));
    socket.on("new_message", (msg) => console.log(`💬 New message for ${username} from ${msg.sender.username}:`, msg.content));

    return socket;
  });

  // Wait for all sockets to connect
  await new Promise((resolve) => setTimeout(resolve, 1000));

  console.log(" Joining rooms...");
  await Promise.all(
    sockets.map((socket, idx) =>
      new Promise<void>((resolve) => {
        socket.emit("join_room", { roomId: ROOM_ID }, (ack: any) => {
          if (ack.success) console.log(`✅ ${USERS[idx].email.split("@")[0]} joined room`);
          else console.log(`❌ ${USERS[idx].email.split("@")[0]} failed to join room:`, ack.error);
          resolve();
        });
      })
    )
  );

  // Wait a bit for everyone to settle in the room
  await new Promise((resolve) => setTimeout(resolve, 1000));

  console.log("🏃 Sending messages...");
  // Each user sends a message
  sockets.forEach((socket, idx) => {
    const username = USERS[idx].email.split("@")[0];
    const message = `Hello from ${username}!`;
    console.log(`➡️ ${username} sending:`, message);
    socket.emit("send_message", { roomId: ROOM_ID, content: message });
  });

  // Wait for messages to propagate
  await new Promise((resolve) => setTimeout(resolve, 2000));

  console.log("🏃 Users leaving room...");
  await Promise.all(
    sockets.map((socket, idx) =>
      new Promise<void>((resolve) => {
        socket.emit("leave_room", { roomId: ROOM_ID });
        console.log(`⬅️ ${USERS[idx].email.split("@")[0]} left room`);
        resolve();
      })
    )
  );

  console.log("❌ Disconnecting sockets...");
  sockets.forEach((socket) => socket.disconnect());
  console.log("✅ Test complete.");
}

runTest().catch(console.error);