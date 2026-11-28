const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const rooms = {};
let aiCounter = 0;

const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['9', '10', 'J', 'Q', 'K', 'A'];
const TRUMP_RANK = { J: 5, 9: 4, A: 3, 10: 2, K: 1, Q: 0 };
const NON_TRUMP_RANK = { A: 5, 10: 4, K: 3, Q: 2, J: 1, 9: 0 };

function createDeck() {
  const d = [];
  for (const s of SUITS) for (const r of RANKS) d.push({ rank: r, suit: s });
  return d;
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function getRank(card, isTrump) {
  return isTrump ? TRUMP_RANK[card.rank] : NON_TRUMP_RANK[card.rank];
}

function getPoints(card, isTrump) {
  if (isTrump) return { J: 20, 9: 14, A: 11, 10: 10, K: 4, Q: 3 }[card.rank] || 0;
  return { A: 11, 10: 10, K: 4, Q: 3, J: 2, 9: 0 }[card.rank] || 0;
}

function cardKey(card) {
  return `${card.rank}${card.suit}`;
}

function getLegalCards(hand, trick, trump) {
  if (!trick || trick.length === 0) return hand.slice();
  const leadSuit = trick[0].card.suit;
  const hasLead = hand.some(c => c.suit === leadSuit);
  if (hasLead) return hand.filter(c => c.suit === leadSuit);

  const trumpsInHand = hand.filter(c => c.suit === trump);
  if (trumpsInHand.length === 0) return hand.slice();

  // Must trump, and must beat the highest trump already played if possible
  const trumpPlayed = trick.filter(t => t.card.suit === trump);
  if (trumpPlayed.length === 0) return trumpsInHand;

  let highestTrumpRank = -1;
  for (const t of trumpPlayed) {
    const r = getRank(t.card, true);
    if (r > highestTrumpRank) highestTrumpRank = r;
  }
  const beating = trumpsInHand.filter(c => getRank(c, true) > highestTrumpRank);
  return beating.length > 0 ? beating : trumpsInHand;
}

io.on('connection', (socket) => {
  socket.on('createRoom', ({ name }) => {
    const roomCode = Math.random().toString(36).substring(2, 6).toUpperCase();
    rooms[roomCode] = {
      players: [{ id: socket.id, name: name || 'Player', team: 0, seat: 0 }],
      game: null,
      scores: [0, 0],
      nextDealer: null
    };
    socket.join(roomCode);
    socket.roomCode = roomCode;
    socket.emit('roomCreated', { roomCode, players: rooms[roomCode].players });
  });

  socket.on('joinRoom', ({ roomCode, name, seat }) => {
    roomCode = (roomCode || '').toUpperCase().trim();
    const room = rooms[roomCode];
    if (!room) return socket.emit('error', 'Room not found. Check the code and try again.');
    if (room.players.length >= 4) return socket.emit('error', 'Room is full.');

    let chosenSeat = typeof seat === 'number' ? seat : room.players.length;
    if (room.players.some(p => p.seat === chosenSeat)) {
      chosenSeat = [0,1,2,3].find(s => !room.players.some(p => p.seat === s)) || room.players.length;
    }
    const team = chosenSeat % 2;
    room.players.push({ id: socket.id, name: name || 'Player', team, seat: chosenSeat });
    socket.join(roomCode);
    socket.roomCode = roomCode;
    io.to(roomCode).emit('playerJoined', { players: room.players, roomCode });
  });

  socket.on('addAI', () => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || room.players.length >= 4) return;
    const seat = [0,1,2,3].find(s => !room.players.some(p => p.seat === s));
    if (seat === undefined) return;
    const team = seat % 2;
    aiCounter++;
    room.players.push({
      id: 'ai-' + aiCounter,
      name: 'Computer ' + aiCounter,
      team,
      seat,
      isAI: true
    });
    io.to(code).emit('playerJoined', { players: room.players, roomCode: code });
  });

  socket.on('startGame', () => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || room.players.length < 4) return socket.emit('error', 'Need 4 players');
    startHand(room, code);
  });

  socket.on('bid', ({ action, suit }) => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || !room.game || (room.game.phase !== 'bid' && room.game.phase !== 'bid2')) return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player || player.seat !== room.game.current) return;

    if (room.game.phase === 'bid') {
      if (action === 'accept') {
        room.game.trump = room.game.upcard.suit;
        room.game.trumpCaller = player.seat;
        room.game.phase = 'play';
        room.game.current = (room.game.dealer + 1) % 4;
        room.game.upcardVisible = false;
        broadcastState(code);
        setTimeout(() => maybeAITurn(code), 1200);
      } else if (action === 'pass') {
        room.game.current = (room.game.current + 1) % 4;
        if (room.game.current === (room.game.dealer + 1) % 4) {
          room.game.phase = 'bid2';
          room.game.upcardVisible = false;
          room.game.current = (room.game.dealer + 1) % 4;
          broadcastState(code);
          setTimeout(() => maybeAITurn(code), 800);
        } else {
          broadcastState(code);
          setTimeout(() => maybeAITurn(code), 800);
        }
      }
    } else if (room.game.phase === 'bid2') {
      if (action === 'name' && suit && SUITS.includes(suit)) {
        room.game.trump = suit;
        room.game.trumpCaller = player.seat;
        room.game.phase = 'play';
        room.game.current = (room.game.dealer + 1) % 4;
        broadcastState(code);
        setTimeout(() => maybeAITurn(code), 1200);
      } else if (action === 'pass') {
        room.game.current = (room.game.current + 1) % 4;
        if (room.game.current === (room.game.dealer + 1) % 4) {
          room.nextDealer = (room.game.dealer + 1) % 4;
          setTimeout(() => startHand(room, code), 1000);
        } else {
          broadcastState(code);
          setTimeout(() => maybeAITurn(code), 800);
        }
      }
    }
  });

  socket.on('playCard', ({ card }) => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || !room.game || room.game.phase !== 'play') return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player || player.seat !== room.game.current) return;

    const legal = getLegalCards(room.game.hands[player.seat], room.game.trick, room.game.trump);
    if (!legal.some(c => cardKey(c) === cardKey(card))) {
      return socket.emit('error', 'That card is not a legal play.');
    }

    playCardForSeat(room, player.seat, card, code);
  });

  socket.on('disconnect', () => {
    const code = socket.roomCode;
    if (!code || !rooms[code]) return;
    const room = rooms[code];
    room.players = room.players.filter(p => p.id !== socket.id);
    if (room.players.length === 0) delete rooms[code];
    else io.to(code).emit('playerLeft', { players: room.players });
  });
});

function playCardForSeat(room, seat, card, code) {
  const hand = room.game.hands[seat];
  const idx = hand.findIndex(c => cardKey(c) === cardKey(card));
  if (idx === -1) return;
  hand.splice(idx, 1);
  room.game.trick.push({ seat, card });

  if (room.game.trick.length === 4) {
    const winnerSeat = resolveTrick(room.game);
    const winningCard = room.game.trick.find(t => t.seat === winnerSeat)?.card;
    room.game.lastTrickWinner = winnerSeat;
    room.game.winningCard = winningCard;
    room.game.showWinning = true;

    const team = winnerSeat % 2;
    if (!room.game.tricksWon) room.game.tricksWon = [0, 0];
    room.game.tricksWon[team]++;

    if (!room.game.captured) room.game.captured = [[], []];
    room.game.trick.forEach(t => room.game.captured[team].push(t.card));

    broadcastState(code);

    setTimeout(() => {
      room.game.current = winnerSeat;
      room.game.trick = [];
      room.game.showWinning = false;
      room.game.winningCard = null;
      if (room.game.hands[0].length === 0) {
        scoreHand(room);
        room.nextDealer = (room.game.dealer + 1) % 4;
        broadcastState(code);
        if (room.scores[0] >= 500 || room.scores[1] >= 500) {
          room.game.phase = 'gameover';
          broadcastState(code);
          return;
        }
        setTimeout(() => startHand(room, code), 2500);
        return;
      }
      broadcastState(code);
      setTimeout(() => maybeAITurn(code), 800);
    }, 2000);
    return;
  } else {
    room.game.current = (room.game.current + 1) % 4;
  }
  broadcastState(code);
  setTimeout(() => maybeAITurn(code), 1200);
}

function maybeAITurn(code) {
  const room = rooms[code];
  if (!room || !room.game) return;
  const currentPlayer = room.players.find(p => p.seat === room.game.current);
  if (!currentPlayer || !currentPlayer.isAI) return;

  if (room.game.phase === 'bid' || room.game.phase === 'bid2') {
    setTimeout(() => {
      if (!room.game) return;
      if (room.game.phase === 'bid') {
        if (Math.random() > 0.55) {
          room.game.trump = room.game.upcard.suit;
          room.game.trumpCaller = currentPlayer.seat;
          room.game.phase = 'play';
          room.game.current = (room.game.dealer + 1) % 4;
          room.game.upcardVisible = false;
          broadcastState(code);
          setTimeout(() => maybeAITurn(code), 1200);
        } else {
          room.game.current = (room.game.current + 1) % 4;
          if (room.game.current === (room.game.dealer + 1) % 4) {
            room.game.phase = 'bid2';
            room.game.upcardVisible = false;
            room.game.current = (room.game.dealer + 1) % 4;
            broadcastState(code);
            setTimeout(() => maybeAITurn(code), 800);
          } else {
            broadcastState(code);
            setTimeout(() => maybeAITurn(code), 800);
          }
        }
      } else if (room.game.phase === 'bid2') {
        if (Math.random() > 0.6) {
          const suit = SUITS[Math.floor(Math.random() * 4)];
          room.game.trump = suit;
          room.game.trumpCaller = currentPlayer.seat;
          room.game.phase = 'play';
          room.game.current = (room.game.dealer + 1) % 4;
          broadcastState(code);
          setTimeout(() => maybeAITurn(code), 1200);
        } else {
          room.game.current = (room.game.current + 1) % 4;
          if (room.game.current === (room.game.dealer + 1) % 4) {
            room.nextDealer = (room.game.dealer + 1) % 4;
            setTimeout(() => startHand(room, code), 1000);
          } else {
            broadcastState(code);
            setTimeout(() => maybeAITurn(code), 800);
          }
        }
      }
    }, 1400);
    return;
  }

  if (room.game.phase === 'play') {
    const hand = room.game.hands[currentPlayer.seat];
    if (hand.length === 0) return;
    const legal = getLegalCards(hand, room.game.trick, room.game.trump);
    if (legal.length === 0) return;
    const card = legal[Math.floor(Math.random() * legal.length)];
    playCardForSeat(room, currentPlayer.seat, card, code);
  }
}

function startHand(room, code) {
  const deck = shuffle(createDeck());
  const hands = [[], [], [], []];
  let dealer = room.nextDealer;
  if (dealer === null || dealer === undefined) {
    dealer = Math.floor(Math.random() * 4);
  }
  room.nextDealer = (dealer + 1) % 4;

  for (let i = 0; i < 24; i++) {
    const seat = (dealer + 1 + i) % 4;
    const card = deck.pop();
    if (i === 23) {
      room._pendingUpcard = card;
    } else {
      hands[seat].push(card);
    }
  }
  const upcard = room._pendingUpcard;
  delete room._pendingUpcard;
  hands[dealer].push(upcard);

  room.game = {
    hands,
    upcard,
    upcardVisible: true,
    trump: null,
    trumpCaller: null,
    phase: 'bid',
    current: (dealer + 1) % 4,
    dealer,
    trick: [],
    lastTrickWinner: null,
    showWinning: false,
    winningCard: null,
    tricksWon: [0, 0],
    captured: [[], []],
    bidMaker: null
  };
  broadcastState(code);
  setTimeout(() => maybeAITurn(code), 1500);
}

function resolveTrick(game) {
  const lead = game.trick[0].card.suit;
  let best = game.trick[0];
  let bestRank = getRank(best.card, best.card.suit === game.trump);
  for (const t of game.trick.slice(1)) {
    const isTrump = t.card.suit === game.trump;
    const r = getRank(t.card, isTrump);
    if (isTrump && (best.card.suit !== game.trump || r > bestRank)) {
      best = t; bestRank = r;
    } else if (t.card.suit === lead && best.card.suit !== game.trump && r > bestRank) {
      best = t; bestRank = r;
    }
  }
  return best.seat;
}

function scoreHand(room) {
  if (!room.game || !room.game.captured) return;
  const trump = room.game.trump;
  let pts = [0, 0];
  for (let team = 0; team < 2; team++) {
    for (const card of room.game.captured[team]) {
      pts[team] += getPoints(card, card.suit === trump);
    }
  }
  const lastWinnerTeam = room.game.lastTrickWinner % 2;
  pts[lastWinnerTeam] += 10;

  room.scores[0] += pts[0];
  room.scores[1] += pts[1];
}

function broadcastState(code) {
  const room = rooms[code];
  if (!room) return;
  room.players.forEach(p => {
    if (p.isAI) return;
    const state = {
      players: room.players.map(pl => ({ name: pl.name, seat: pl.seat, team: pl.team, isAI: !!pl.isAI })),
      scores: room.scores,
      phase: room.game?.phase || 'lobby',
      current: room.game?.current,
      dealer: room.game?.dealer,
      trump: room.game?.trump,
      trumpCaller: room.game?.trumpCaller ?? null,
      upcard: (room.game?.upcardVisible && room.game?.upcard) || null,
      trick: room.game?.trick || [],
      lastTrickWinner: room.game?.lastTrickWinner ?? null,
      showWinning: !!room.game?.showWinning,
      winningCard: room.game?.winningCard || null,
      hand: room.game?.hands[p.seat] || [],
      legalCards: room.game?.phase === 'play' && room.game?.current === p.seat
        ? getLegalCards(room.game.hands[p.seat] || [], room.game.trick, room.game.trump).map(cardKey)
        : [],
      handCounts: room.game?.hands.map(h => h.length) || [0,0,0,0],
      mySeat: p.seat,
      gameStarted: !!room.game,
      gameOver: room.scores[0] >= 500 || room.scores[1] >= 500
    };
    io.to(p.id).emit('gameState', state);
  });
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
