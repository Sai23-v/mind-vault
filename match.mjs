export const MAX_PLAYERS = 8;
export const ROUNDS = 5;
export const LIFETIME = 24 * 60 * 60 * 1000;
export const CODE = /^[A-HJ-NP-Z2-9]{8}$/;
export class MatchError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function requireThat(ok, status, message) {
  if (!ok) throw new MatchError(status, message);
}
function nameOf(value) {
  requireThat(typeof value === "string", 400, "Enter your nickname.");
  const name = value.trim().replace(/\s+/g, " ");
  requireThat(
    name.length >= 1 &&
      name.length <= 22 &&
      !/[\u0000-\u001f\u007f]/.test(name),
    400,
    "Use a nickname of 1 to 22 characters.",
  );
  return name;
}
function player(key, name) {
  return { key, id: crypto.randomUUID(), name, answers: [], shown: null };
}
export function create(key, body) {
  requireThat(
    ["forward", "reverse"].includes(body.mode) &&
      [1500, 3000, 5000].includes(body.pace),
    400,
    "Choose a valid drill and view time.",
  );
  return {
    host: key,
    mode: body.mode,
    pace: body.pace,
    phase: "lobby",
    game: 0,
    sequences: [],
    players: [player(key, nameOf(body.name))],
  };
}
const randomDigits = (length) =>
  Array.from(crypto.getRandomValues(new Uint8Array(length)), (n) =>
    String(n % 10),
  ).join("");
export function apply(
  room,
  key,
  action,
  body,
  now = Date.now(),
  generate = randomDigits,
) {
  const me = room.players.find((p) => p.key === key);
  if (action === "join") {
    if (me) return false;
    requireThat(
      room.phase === "lobby",
      409,
      "This match has started. Ask the host for a new room.",
    );
    requireThat(
      room.players.length < MAX_PLAYERS,
      409,
      "All eight seats are taken.",
    );
    const name = nameOf(body.name);
    requireThat(
      !room.players.some((p) => p.name.toLowerCase() === name.toLowerCase()),
      409,
      "That nickname is taken. Choose another.",
    );
    room.players.push(player(key, name));
    return true;
  }
  requireThat(me, 403, "Join this room to play.");
  requireThat(
    Number.isInteger(body.game) && body.game === room.game,
    409,
    "The match has changed. Your screen will refresh.",
  );
  if (action === "leave") {
    requireThat(
      room.phase === "lobby" && key !== room.host,
      409,
      "You can leave the lobby before the match starts.",
    );
    room.players = room.players.filter((p) => p !== me);
    return true;
  }
  if (["start", "finish", "rematch"].includes(action)) {
    requireThat(key === room.host, 403, "Only the host can do that.");
    if (action === "finish") {
      if (room.phase === "done") return false;
      requireThat(room.phase === "playing", 409, "The match has not started.");
      room.phase = "done";
      return true;
    }
    if (action === "rematch") {
      requireThat(
        room.phase === "done",
        409,
        "Finish the current match first.",
      );
      room.game++;
      room.phase = "lobby";
      room.sequences = [];
      room.players.forEach((p) => {
        p.answers = [];
        p.shown = null;
      });
      return true;
    }
    if (room.phase === "playing") return false;
    requireThat(
      room.phase === "lobby" && room.players.length >= 2,
      409,
      "At least two players must join.",
    );
    room.sequences = Array.from({ length: ROUNDS }, (_, i) => generate(i + 3));
    room.phase = "playing";
    return true;
  }
  requireThat(
    ["reveal", "answer"].includes(action),
    400,
    "Unknown game action.",
  );
  const round = body.round;
  requireThat(
    Number.isInteger(round) && round >= 0 && round < ROUNDS,
    400,
    "Invalid round.",
  );
  if (round < me.answers.length) return false;
  requireThat(
    room.phase === "playing" && round === me.answers.length,
    409,
    "Refresh to see your current round.",
  );
  if (action === "reveal") {
    if (me.shown !== null) return false;
    me.shown = now;
    return true;
  }
  requireThat(
    me.shown !== null && now >= me.shown + room.pace,
    409,
    "Wait until the digits disappear.",
  );
  const target = room.sequences[round];
  requireThat(
    typeof body.answer === "string" &&
      /^\d+$/.test(body.answer) &&
      body.answer.length === target.length,
    400,
    "Enter all " + target.length + " digits, including any leading zeros.",
  );
  const expected =
    room.mode === "reverse" ? [...target].reverse().join("") : target;
  me.answers.push({ entry: body.answer, right: body.answer === expected });
  me.shown = null;
  if (room.players.every((p) => p.answers.length === ROUNDS))
    room.phase = "done";
  return true;
}
export function project(room, key, code, expires, now = Date.now()) {
  const me = room.players.find((p) => p.key === key);
  requireThat(me, 403, "Join this room to see the scoreboard.");
  const round = me.answers.length;
  const showing =
    room.phase === "playing" && me.shown !== null && now < me.shown + room.pace;
  const previous = round ? room.sequences[round - 1] : null;
  return {
    code,
    expires,
    game: room.game,
    phase: room.phase,
    mode: room.mode,
    pace: room.pace,
    isHost: key === room.host,
    me: me.id,
    round,
    started: me.shown !== null,
    number: showing ? room.sequences[round] : null,
    remaining: showing ? me.shown + room.pace - now : 0,
    previous: previous
      ? {
          ...me.answers[round - 1],
          expected:
            room.mode === "reverse"
              ? [...previous].reverse().join("")
              : previous,
        }
      : null,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      host: p.key === room.host,
      answered: p.answers.length,
      score: p.answers.filter((a) => a.right).length,
    })),
  };
}
