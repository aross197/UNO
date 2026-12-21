const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const Database = require("better-sqlite3");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const DB_PATH = process.env.DB_PATH || "uno-arena.sqlite";
const db = new Database(DB_PATH);

const PORT = process.env.PORT || 3000;
const COLORS = ["red", "blue", "green", "yellow"];

db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  wins INTEGER DEFAULT 0,
  games INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS rooms (
  code TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  status TEXT DEFAULT 'waiting',
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);

const saveRoom = db.prepare(`
INSERT INTO rooms(code,state,status,updated_at)
VALUES(?,?,?,CURRENT_TIMESTAMP)
ON CONFLICT(code) DO UPDATE SET
state=excluded.state,
status=excluded.status,
updated_at=CURRENT_TIMESTAMP
`);

const loadRoom = db.prepare("SELECT state FROM rooms WHERE code=?");
const updatePlayer = db.prepare(`
INSERT INTO players(id,name) VALUES(?,?)
ON CONFLICT(id) DO UPDATE SET name=excluded.name
`);
const updateStats = db.prepare(`
UPDATE players SET games=games+1 WHERE id=?
`);
const updateWin = db.prepare(`
UPDATE players SET wins=wins+1 WHERE id=?
`);

const rooms = new Map();
const queue = [];
const sockets = new Map();

function makeCode() {
  let code;
  do {
    code = crypto.randomBytes(3).toString("hex").toUpperCase();
  } while (rooms.has(code) || loadRoom.get(code));
  return code;
}

function makeDeck() {
  const deck = [];

  for (const color of COLORS) {
    deck.push({ color, value: "0" });

    for (let n = 1; n <= 9; n++) {
      deck.push({ color, value: String(n) });
      deck.push({ color, value: String(n) });
    }

    for (const value of ["skip", "reverse", "+2"]) {
      deck.push({ color, value });
      deck.push({ color, value });
    }
  }

  for (let i = 0; i < 4; i++) {
    deck.push({ color: "wild", value: "wild" });
    deck.push({ color: "wild", value: "+4" });
  }

  return shuffle(deck);
}

function shuffle(deck) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function createRoom() {
  const code = makeCode();
  const room = {
    code,
    players: [],
    deck: [],
    discard: [],
    turn: 0,
    direction: 1,
    activeColor: null,
    started: false,
    winner: null,
    message: "Waiting for players.",
    lastAction: null
  };
  rooms.set(code, room);
  persist(room);
  return room;
}

function persist(room) {
  saveRoom.run(
    room.code,
    JSON.stringify(room),
    room.started ? (room.winner ? "finished" : "playing") : "waiting"
  );
}

function restoreRoom(code) {
  if (rooms.has(code)) return rooms.get(code);

  const row = loadRoom.get(code);
  if (!row) return null;

  try {
    const room = JSON.parse(row.state);
    rooms.set(code, room);
    return room;
  } catch {
    return null;
  }
}

function playerById(room, id) {
  return room.players.find(p => p.id === id);
}

function addPlayer(room, id, name) {
  let player = playerById(room, id);

  if (player) {
    player.name = name;
    player.connected = true;
    return player;
  }

  if (room.started) throw Error("This game has already started.");
  if (room.players.length >= 4) throw Error("This room is full.");

  player = {
    id,
    name,
    hand: [],
    connected: true,
    calledUno: false
  };

  room.players.push(player);
  return player;
}

function drawCard(room) {
  if (!room.deck.length) {
    if (room.discard.length <= 1) return null;

    const top = room.discard.pop();
    room.deck = shuffle(room.discard.splice(0));
    room.discard = [top];
  }

  return room.deck.pop() || null;
}

function nextTurn(room, steps = 1) {
  const count = room.players.length;
  room.turn = (room.turn + room.direction * steps + count * 10) % count;
}

function startGame(room) {
  if (room.players.length < 2) throw Error("At least two players are required.");
  if (room.started) throw Error("Game already started.");

  room.deck = makeDeck();
  room.discard = [];
  room.turn = 0;
  room.direction = 1;
  room.activeColor = null;
  room.winner = null;

  for (const player of room.players) {
    player.hand = [];
    player.calledUno = false;
    while (player.hand.length < 7) {
      const card = drawCard(room);
      if (!card) break;
      player.hand.push(card);
    }
  }

  let first = drawCard(room);
  while (first && first.color === "wild") {
    room.deck.unshift(first);
    first = drawCard(room);
  }

  room.discard.push(first);
  room.activeColor = first.color;
  room.started = true;
  room.message = "The game is on!";

  if (first.value === "skip" || first.value === "+2") nextTurn(room);
}

function canPlay(card, top, activeColor) {
  return card.color === "wild" ||
    card.color === activeColor ||
    card.value === top.value;
}

function publicState(room, viewerId) {
  return {
    code: room.code,
    started: room.started,
    turn: room.turn,
    direction: room.direction,
    activeColor: room.activeColor,
    topCard: room.discard.at(-1) || null,
    winner: room.winner,
    message: room.message,
    players: room.players.map(p => {
      const hand = (p.hand || []).filter(Boolean);
      return {
        id: p.id,
        name: p.name,
        connected: p.connected,
        cards: hand.length,
        hand: p.id === viewerId ? hand : undefined
      };
    })
  };
}

function sendState(room) {
  for (const player of room.players) {
    const socketId = sockets.get(player.id);
    const socket = socketId && io.sockets.sockets.get(socketId);

    if (socket) {
      socket.emit("state", publicState(room, player.id));
    }
  }
}

function announce(room, message) {
  room.message = message;
  persist(room);
  sendState(room);
}

function removeFromQueue(id) {
  const index = queue.findIndex(p => p.id === id);
  if (index !== -1) queue.splice(index, 1);
}

function finishGame(room, winner) {
  room.winner = winner.name;
  room.message = `${winner.name} wins the game!`;

  for (const p of room.players) {
    updateStats.run(p.id);
  }

  updateWin.run(winner.id);
  persist(room);
  sendState(room);
}

function playCard(room, player, index, chosenColor) {
  if (!room.started || room.winner) throw Error("The game is not active.");
  if (room.players[room.turn].id !== player.id) throw Error("It is not your turn.");

  const card = player.hand[index];
  const top = room.discard.at(-1);

  if (!card) throw Error("That card is not in your hand.");
  if (!canPlay(card, top, room.activeColor)) throw Error("That card cannot be played.");

  if (card.color === "wild" && !COLORS.includes(chosenColor)) {
    throw Error("Choose a color for your Wild card.");
  }

  player.hand.splice(index, 1);
  room.discard.push(card);
  room.activeColor = card.color === "wild" ? chosenColor : card.color;
  player.calledUno = false;

  if (player.hand.length === 0) {
    finishGame(room, player);
    return;
  }

  let steps = 1;

  if (card.value === "reverse") {
    room.direction *= -1;
    if (room.players.length === 2) steps = 2;
  }

  if (card.value === "skip") steps = 2;

  if (card.value === "+2" || card.value === "+4") {
    const targetIndex =
      (room.turn + room.direction + room.players.length) % room.players.length;
    const target = room.players[targetIndex];
    const amount = card.value === "+2" ? 2 : 4;

    for (let i = 0; i < amount; i++) {
      const drawn = drawCard(room);
      if (drawn) target.hand.push(drawn);
      else break;
    }
    steps = 2;
  }

  nextTurn(room, steps);
  announce(room, `${player.name} played ${card.value}.`);
}

function handleAction(socket, data) {
  const room = rooms.get(socket.data.room);
  if (!room) return;

  const player = playerById(room, socket.data.playerId);
  if (!player) return;

  try {
    switch (data.type) {
      case "start":
        if (room.players[0].id !== player.id) throw Error("Only the room host can start.");
        startGame(room);
        announce(room, "Game started. Good luck!");
        break;

      case "play":
        playCard(room, player, Number(data.index), data.color);
        break;

      case "draw": {
        if (!room.started || room.winner) throw Error("No active game.");
        if (room.players[room.turn].id !== player.id) throw Error("It is not your turn.");

        const card = drawCard(room);
        if (card) player.hand.push(card);

        nextTurn(room);
        announce(room, `${player.name} drew a card.`);
        break;
      }

      case "uno":
        if (player.hand.length !== 1) throw Error("You can only call UNO with one card.");
        player.calledUno = true;
        announce(room, `${player.name} called UNO!`);
        break;

      case "catch": {
        const target = playerById(room, data.playerId);
        if (!target || target.id === player.id || target.hand.length !== 1 ||
            target.calledUno) throw Error("That player cannot be caught.");

        for (let i = 0; i < 2; i++) {
          const card = drawCard(room);
          if (card) target.hand.push(card);
        }
        target.calledUno = false;
        announce(room, `${player.name} caught ${target.name}! Two-card penalty.`);
        break;
      }

      default:
        throw Error("Unknown game action.");
    }
  } catch (error) {
    socket.emit("gameError", error.message);
  }
}

function connectPlayer(socket, room, player) {
  socket.data.room = room.code;
  socket.data.playerId = player.id;
  sockets.set(player.id, socket.id);
  socket.join(room.code);

  // Avoid stacking duplicate listeners on reconnect
  socket.removeAllListeners("gameAction");
  socket.removeAllListeners("disconnect");

  socket.on("gameAction", data => handleAction(socket, data));

  socket.on("disconnect", () => {
    const current = playerById(room, player.id);
    if (current) {
      current.connected = false;
      sockets.delete(player.id);
      announce(room, `${current.name} disconnected. They can reconnect using the same player ID.`);
    }
  });

  sendState(room);
}

io.on("connection", socket => {
  socket.on("createRoom", data => {
    try {
      const id = String(data.playerId || crypto.randomUUID());
      const name = String(data.name || "Player").trim().slice(0, 18) || "Player";
      updatePlayer.run(id, name);

      const room = createRoom();
      const player = addPlayer(room, id, name);
      persist(room);
      socket.emit("joined", { room: room.code, playerId: id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });

  socket.on("joinRoom", data => {
    try {
      const id = String(data.playerId || crypto.randomUUID());
      const name = String(data.name || "Player").trim().slice(0, 18) || "Player";
      const code = String(data.code || "").toUpperCase();
      const room = restoreRoom(code);

      if (!room) throw Error("Room not found.");
      updatePlayer.run(id, name);

      const player = addPlayer(room, id, name);
      persist(room);
      socket.emit("joined", { room: room.code, playerId: id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });

  socket.on("quickMatch", data => {
    try {
      const id = String(data.playerId || crypto.randomUUID());
      const name = String(data.name || "Player").trim().slice(0, 18) || "Player";
      updatePlayer.run(id, name);
      removeFromQueue(id);

      let room = null;
      while (queue.length && !room) {
        const waiting = queue.shift();
        const candidate = restoreRoom(waiting.room);
        if (candidate && !candidate.started && candidate.players.length < 4) room = candidate;
      }

      if (!room) {
        room = createRoom();
        queue.push({ id, room: room.code });
      }

      const player = addPlayer(room, id, name);
      persist(room);
      socket.emit("joined", { room: room.code, playerId: id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });

  socket.on("reconnectRoom", data => {
    try {
      const room = restoreRoom(String(data.code || "").toUpperCase());
      if (!room) throw Error("Room not found.");

      const player = playerById(room, String(data.playerId || ""));
      if (!player) throw Error("Player not found in this room.");

      player.connected = true;
      persist(room);
      socket.emit("joined", { room: room.code, playerId: player.id });
      connectPlayer(socket, room, player);
    } catch (error) {
      socket.emit("gameError", error.message);
    }
  });
});

// Lightweight leaderboard endpoint
app.get("/api/leaderboard", (req, res) => {
  const rows = db.prepare(`
    SELECT name,wins,games,
    CASE WHEN games>0 THEN ROUND(wins*100.0/games,1) ELSE 0 END AS winRate
    FROM players ORDER BY wins DESC,games ASC LIMIT 20
  `).all();
  res.json(rows);
});

app.get("/health", (req, res) => res.json({ status: "online" }));

const path = require("path");
const fs = require("fs");
app.get("/", (req, res) => {
  res.type("html").send(fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8"));
});

server.listen(PORT, () => {
  console.log("UNO ARENA running on port " + PORT);
});
