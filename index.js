import express from "express";
import http from "http";
import cors from "cors";
import { Server } from "socket.io";

const app = express();
app.use(cors());
app.get("/", (_, res) => res.send("Memory Match WebSocket server is running."));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

const rooms = new Map();

function makeDeck(pairs = 8) {
  const emojis = ["🍕", "🚀", "🐶", "🎧", "🌈", "🍉", "🧩", "🎲", "🔥", "🍩", "🦄", "⚡️"];
  const values = emojis.slice(0, pairs);
  const deck = values.flatMap((v, i) => [{ id: i * 2, value: v }, { id: i * 2 + 1, value: v }]);
  
  // shuffle
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck.map((c, idx) => ({ ...c, pos: idx }));
}

function initialRoomState() {
  return {
    players: {}, // socketId -> { name, score: 0 }
    order: [],   // [socketIdA, socketIdB]
    deck: makeDeck(8),
    flipped: [], // [{pos, socketId}]
    matched: new Set(), // positions that are matched
    turn: null,
    started: false
  };
}

function publicState(room) {
  return {
    players: room.order.map(id => ({ id, ...room.players[id] })),
    deck: room.deck.map(card => ({
      pos: card.pos,
      // client uses face if flipped or matched; server still sends value to keep demo simple
      value: card.value
    })),
    flipped: room.flipped.map(f => f.pos),
    matched: Array.from(room.matched),
    turn: room.turn,
    started: room.started
  };
}

function broadcastState(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  io.to(roomId).emit("game_state", publicState(room));
}

function tryStart(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  if (room.started) return;
  if (room.order.length === 2) {
    room.started = true;
    room.turn = room.order[Math.floor(Math.random() * 2)];
    io.to(roomId).emit("game_start", { roomId });
    broadcastState(roomId);
  }
}

function endIfDone(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  if (room.matched.size === room.deck.length) {
    const [a, b] = room.order;
    const scoreA = room.players[a]?.score ?? 0;
    const scoreB = room.players[b]?.score ?? 0;
    let winner = null;
    if (scoreA > scoreB) winner = a;
    else if (scoreB > scoreA) winner = b;
    io.to(roomId).emit("game_over", { winner, scores: { [a]: scoreA, [b]: scoreB } });
    // allow rematch by resetting state
  }
}

io.on("connection", socket => {
  socket.on("join_room", ({ roomId, name }) => {
    if (!roomId || !name) return;

    if (!rooms.has(roomId)) rooms.set(roomId, initialRoomState());
    const room = rooms.get(roomId);

    if (room.order.length >= 2 && !room.players[socket.id]) {
      socket.emit("room_full");
      return;
    }

    socket.join(roomId);

    room.players[socket.id] = { name: String(name).slice(0, 20), score: 0 };
    if (!room.order.includes(socket.id)) room.order.push(socket.id);

    io.to(roomId).emit("player_joined", { id: socket.id, name: room.players[socket.id].name });
    broadcastState(roomId);
    tryStart(roomId);
  });

  socket.on("flip_card", ({ roomId, pos }) => {
    const room = rooms.get(roomId);
    if (!room || !room.started) return;
    if (room.turn !== socket.id) return; // not your turn
    if (room.flipped.length >= 2) return; // already flipping two
    if (room.matched.has(pos)) return; // already matched
    if (room.flipped.find(f => f.pos === pos)) return; // same card

    const card = room.deck.find(c => c.pos === pos);
    if (!card) return;

    room.flipped.push({ pos, socketId: socket.id });
    broadcastState(roomId);

    if (room.flipped.length === 2) {
      const [a, b] = room.flipped;
      const cardA = room.deck.find(c => c.pos === a.pos);
      const cardB = room.deck.find(c => c.pos === b.pos);
      const isMatch = cardA.value === cardB.value;

      if (isMatch) {
        room.matched.add(a.pos);
        room.matched.add(b.pos);
        room.players[socket.id].score += 1;
        room.flipped = [];
        // same player keeps turn
        broadcastState(roomId);
        endIfDone(roomId);
      } else {
        // brief reveal then hide & switch turn
        setTimeout(() => {
          room.flipped = [];
          // switch turn
          const idx = room.order.indexOf(room.turn);
          room.turn = room.order[(idx + 1) % room.order.length];
          broadcastState(roomId);
        }, 800);
      }
    }
  });

  socket.on("restart", ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room) return;
    // reset scores but keep players & order
    room.deck = makeDeck(8);
    room.flipped = [];
    room.matched = new Set();
    room.started = true;
    Object.keys(room.players).forEach(id => (room.players[id].score = 0));
    room.turn = room.order[Math.floor(Math.random() * room.order.length)];
    io.to(roomId).emit("game_start", { roomId });
    broadcastState(roomId);
  });

  socket.on("disconnecting", () => {
    const joinedRooms = Array.from(socket.rooms).filter(r => r !== socket.id);
    joinedRooms.forEach(roomId => {
      const room = rooms.get(roomId);
      if (!room) return;
      delete room.players[socket.id];
      room.order = room.order.filter(id => id !== socket.id);
      io.to(roomId).emit("opponent_left", { id: socket.id });
      if (room.order.length === 0) {
        rooms.delete(roomId);
      } else {
        // reset game if someone left mid-game
        room.deck = makeDeck(8);
        room.flipped = [];
        room.matched = new Set();
        room.started = false;
        room.turn = null;
        broadcastState(roomId);
      }
    });
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log(`WS server listening on http://localhost:${PORT}`));
