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

const SUITS = ['\u2660', '\u2665', '\u2666', '\u2663'];
const RANKS = ['9', '10', 'J', 'Q', 'K', 'A'];
const TRUMP_RANK = { J: 5, 9: 4, A: 3, 10: 2, K: 1, Q: 0 };
const NON_TRUMP_RANK = { A: 5, 10: 4, K: 3, Q: 2, J: 1, 9: 0 };
const SEQ_RANK = { A: 5, K: 4, Q: 3, J: 2, 10: 1, 9: 0 };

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

function hasTrump(hand, suit) {
  return hand.some(c => c.suit === suit);
}

function getLegalCards(hand, trick, trump) {
  if (!trick || trick.length === 0) return hand.slice();
  const leadSuit = trick[0].card.suit;
  const hasLead = hand.some(c => c.suit === leadSuit);
  if (hasLead) return hand.filter(c => c.suit === leadSuit);

  const trumpsInHand = hand.filter(c => c.suit === trump);
  if (trumpsInHand.length === 0) return hand.slice();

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

function detectMelds(hand, trump) {
  const melds = [];
  const byRank = {};
  hand.forEach(c => {
    if (!byRank[c.rank]) byRank[c.rank] = [];
    byRank[c.rank].push(c);
  });
  for (const rank of Object.keys(byRank)) {
    if (byRank[rank].length >= 4) {
      let points = 100;
      if (rank === 'J') points = 200;
      melds.push({ type: 'four', rank, points, cards: byRank[rank].slice(0, 4) });
    }
  }
  const bySuit = {};
  hand.forEach(c => {
    if (!bySuit[c.suit]) bySuit[c.suit] = [];
    bySuit[c.suit].push(c);
  });
  for (const suit of Object.keys(bySuit)) {
    const cards = bySuit[suit].slice().sort((a, b) => SEQ_RANK[b.rank] - SEQ_RANK[a.rank]);
    if (cards.length >= 3) {
      let longest = 1;
      let bestLen = 0;
      let bestEnd = -1;
      for (let i = 1; i < cards.length; i++) {
        if (SEQ_RANK[cards[i-1].rank] === SEQ_RANK[cards[i].rank] + 1) {
          longest++;
          if (longest > bestLen) { bestLen = longest; bestEnd = i; }
        } else {
          longest = 1;
        }
      }
      if (bestLen >= 3) {
        const len = Math.min(bestLen, 5);
        const pts = len === 5 ? 100 : len === 4 ? 50 : 20;
        const seqCards = cards.slice(bestEnd - len + 1, bestEnd + 1);
        melds.push({ type: 'seq', length: len, suit, points: pts, cards: seqCards, high: SEQ_RANK[seqCards[0].rank], isTrump: suit === trump });
      }
    }
  }
  return melds;
}

function bestMeldRank(meld) {
  if (!meld) return -1;
  if (meld.type === 'four') {
    const order = { 'J': 6, 'A': 5, 'K': 4, 'Q': 3, '10': 2, '9': 1 };
    return 1000 + (order[meld.rank] || 0);
  }
  if (meld.type === 'seq') {
    return meld.length * 100 + (meld.high || 0);
  }
  return 0;
}

function processMelds(room) {
  const trump = room.game.trump;
  const playerMelds = [[], [], [], []];
  for (let s = 0; s < 4; s++) {
    playerMelds[s] = detectMelds(room.game.hands[s], trump);
  }
  const teamBest = [null, null];
  const teamMeldPoints = [0, 0];
  for (let s = 0; s < 4; s++) {
    const team = s % 2;
    let best = null;
    let bestRank = -1;
    for (const m of playerMelds[s]) {
      const r = bestMeldRank(m);
      if (r > bestRank) {
        bestRank = r;
        best = m;
      }
    }
    if (best && (!teamBest[team] || bestMeldRank(best) > bestMeldRank(teamBest[team]))) {
      teamBest[team] = best;
    }
  }
  let winningTeam = -1;
  if (teamBest[0] && teamBest[1]) {
    const r0 = bestMeldRank(teamBest[0]);
    const r1 = bestMeldRank(teamBest[1]);
    if (r0 > r1) winningTeam = 0;
    else if (r1 > r0) winningTeam = 1;
  } else if (teamBest[0]) winningTeam = 0;
  else if (teamBest[1]) winningTeam = 1;
  if (winningTeam >= 0) {
    for (let s = 0; s < 4; s++) {
      if (s % 2 === winningTeam) {
        for (const m of playerMelds[s]) {
          teamMeldPoints[winningTeam] += m.points;
        }
      }
    }
  }
  room.game.meldPoints = teamMeldPoints;
  room.game.melds = playerMelds;
  room.game.winningMeldTeam = winningTeam;
}

io.on('connection', (socket) => {
  socket.on('createRoom', ({ name, testMode }) => {
    const roomCode = Math.random().toString(36).substring(2, 6).toUpperCase();
    rooms[roomCode] = {
      players: [{ id: socket.id, name: name || 'Player', team: 0, seat: 0, disconnected: false }],
      game: null,
      scores: [0, 0],
      nextDealer: null,
      testMode: !!testMode
    };
    socket.join(roomCode);
    socket.roomCode = roomCode;
    socket.emit('roomCreated', { roomCode, players: rooms[roomCode].players });
  });

  socket.on('joinRoom', ({ roomCode, name, seat }) => {
    roomCode = (roomCode || '').toUpperCase().trim();
    const room = rooms[roomCode];
    if (!room) return socket.emit('error', 'Room not found. Check the code and try again.');

    const existing = room.players.find(p => p.name === (name || 'Player') && !p.isAI);
    if (existing) {
      existing.id = socket.id;
      existing.disconnected = false;
      socket.join(roomCode);
      socket.roomCode = roomCode;
      io.to(roomCode).emit('playerJoined', { players: room.players, roomCode });
      if (room.game) broadcastState(roomCode);
      return;
    }

    const activeCount = room.players.filter(p => !p.disconnected).length;
    if (activeCount >= 4) return socket.emit('error', 'Room is full.');

    let chosenSeat = typeof seat === 'number' ? seat : null;
    if (chosenSeat === null || room.players.some(p => p.seat === chosenSeat && !p.disconnected)) {
      chosenSeat = [0,1,2,3].find(s => !room.players.some(p => p.seat === s && !p.disconnected));
    }
    if (chosenSeat === undefined) return socket.emit('error', 'No open seats.');
    const team = chosenSeat % 2;
    room.players.push({ id: socket.id, name: name || 'Player', team, seat: chosenSeat, disconnected: false });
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
      isAI: true,
      disconnected: false
    });
    io.to(code).emit('playerJoined', { players: room.players, roomCode: code });
  });

  socket.on('startGame', () => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || room.players.length < 4) return socket.emit('error', 'Need 4 players');
    startHand(room, code);
  });

  socket.on('newGame', () => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room) return;
    room.scores = [0, 0];
    room.nextDealer = null;
    room.game = null;
    io.to(code).emit('playerJoined', { players: room.players, roomCode: code });
    broadcastState(code);
  });

  socket.on('dismissSummary', () => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || !room.game || !room.game.waitingForDismiss) return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;
    if (!room.game.dismissed) room.game.dismissed = new Set();
    room.game.dismissed.add(player.seat);
    const humanPlayers = room.players.filter(p => !p.isAI);
    const allDismissed = humanPlayers.every(p => room.game.dismissed.has(p.seat));
    if (allDismissed) {
      room.game.waitingForDismiss = false;
      room.game.showSummary = false;
      setTimeout(() => startHand(room, code), 500);
    } else {
      broadcastState(code);
    }
  });

  socket.on('claimMeld', () => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || !room.game || !room.game.meldClaimOpen) return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;
    if (room.game.firstCardsPlayed && room.game.firstCardsPlayed.has(player.seat)) return;
    if (!room.game.claimedMeld) room.game.claimedMeld = new Set();
    if (room.game.claimedMeld.has(player.seat)) return;
    room.game.claimedMeld.add(player.seat);

    const hand = room.game.hands[player.seat];
    const melds = detectMelds(hand, room.game.trump);
    if (melds.length > 0) {
      room.game.claimedValid = room.game.claimedValid || new Set();
      room.game.claimedValid.add(player.seat);
      room.game.pendingShow = room.game.pendingShow || new Set();
      room.game.pendingShow.add(player.seat);
      room.game.meldBanner = (room.game.meldBanner || '') + player.name + ' claims meld. ';
    }
    broadcastState(code);
  });

  socket.on('showClaimedMeld', () => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || !room.game || !room.game.pendingShow) return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player || !room.game.pendingShow.has(player.seat)) return;
    room.game.pendingShow.delete(player.seat);
    const hand = room.game.hands[player.seat];
    const melds = detectMelds(hand, room.game.trump);
    room.game.shownMelds = room.game.shownMelds || [[], [], [], []];
    room.game.shownMelds[player.seat] = melds.map(m => ({
      ...m,
      remaining: m.cards.filter(c => hand.some(h => cardKey(h) === cardKey(c)))
    }));
    room.game.meldBanner = (room.game.meldBanner || '') + player.name + ' shows meld. ';
    broadcastState(code);
  });

  socket.on('leaveGame', () => {
    const code = socket.roomCode;
    if (!code || !rooms[code]) return;
    const room = rooms[code];
    room.players = room.players.filter(p => p.id !== socket.id);
    socket.leave(code);
    socket.roomCode = null;
    if (room.players.length === 0) {
      delete rooms[code];
    } else {
      io.to(code).emit('playerLeft', { players: room.players });
      if (room.game) broadcastState(code);
    }
  });

  socket.on('changeSeat', ({ seat }) => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || typeof seat !== 'number' || seat < 0 || seat > 3) return;
    if (room.game && room.game.phase && room.game.phase !== 'bid' && room.game.phase !== 'bid2') {
      return socket.emit('error', 'Can only change seats before the hand starts or during bidding.');
    }
    if (room.players.some(p => p.seat === seat && p.id !== socket.id)) {
      return socket.emit('error', 'That seat is taken.');
    }
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;
    player.seat = seat;
    player.team = seat % 2;
    io.to(code).emit('playerJoined', { players: room.players, roomCode: code });
    if (room.game) broadcastState(code);
  });

  socket.on('bid', ({ action, suit }) => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || !room.game || (room.game.phase !== 'bid' && room.game.phase !== 'bid2')) return;
    const player = room.players.find(p => p.id === socket.id);
    if (!player || player.seat !== room.game.current) return;
    const hand = room.game.hands[player.seat];

    if (room.game.phase === 'bid') {
      if (action === 'accept') {
        if (!hasTrump(hand, room.game.upcard.suit)) {
          return socket.emit('error', 'You must hold at least one trump to accept.');
        }
        room.game.trump = room.game.upcard.suit;
        room.game.trumpCaller = player.seat;
        room.game.trumpMakerTeam = player.team;
        room.game.phase = 'play';
        room.game.current = (room.game.dealer + 1) % 4;
        room.game.upcardVisible = false;
        room.game.meldClaimOpen = true;
        processMelds(room);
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
        if (suit === room.game.upcard.suit) {
          return socket.emit('error', 'Must name a different suit from the turned-down card.');
        }
        if (!hasTrump(hand, suit)) {
          return socket.emit('error', 'You must hold at least one of the named suit.');
        }
        room.game.trump = suit;
        room.game.trumpCaller = player.seat;
        room.game.trumpMakerTeam = player.team;
        room.game.phase = 'play';
        room.game.current = (room.game.dealer + 1) % 4;
        room.game.meldClaimOpen = true;
        processMelds(room);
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

    room.game.processing = false;

    const isLead = !room.game.trick || room.game.trick.length === 0;
    const legal = isLead ? room.game.hands[player.seat] : getLegalCards(room.game.hands[player.seat], room.game.trick, room.game.trump);
    if (!legal.some(c => cardKey(c) === cardKey(card))) {
      return socket.emit('error', 'That card is not a legal play.');
    }

    playCardForSeat(room, player.seat, card, code);
  });

  socket.on('disconnect', () => {
    const code = socket.roomCode;
    if (!code || !rooms[code]) return;
    const room = rooms[code];
    const player = room.players.find(p => p.id === socket.id);
    if (player && !player.isAI) {
      player.disconnected = true;
      player.id = null;
      io.to(code).emit('playerLeft', { players: room.players });
    }
  });
});

function playCardForSeat(room, seat, card, code) {
  room.game.processing = true;
  const hand = room.game.hands[seat];
  const idx = hand.findIndex(c => cardKey(c) === cardKey(card));
  if (idx === -1) {
    room.game.processing = false;
    return;
  }
  hand.splice(idx, 1);
  room.game.trick.push({ seat, card });

  if (!room.game.firstCardsPlayed) room.game.firstCardsPlayed = new Set();
  room.game.firstCardsPlayed.add(seat);
  if (room.game.firstCardsPlayed.size >= 4) {
    room.game.meldClaimOpen = false;
  }

  if ((card.rank === 'K' || card.rank === 'Q') && card.suit === room.game.trump) {
    if (!room.game.bellPlayed) room.game.bellPlayed = {};
    if (!room.game.bellPlayed[seat]) room.game.bellPlayed[seat] = new Set();
    room.game.bellPlayed[seat].add(card.rank);
    if (room.game.bellPlayed[seat].has('K') && room.game.bellPlayed[seat].has('Q')) {
      if (!room.game.bellAwarded) room.game.bellAwarded = new Set();
      if (!room.game.bellAwarded.has(seat)) {
        room.game.bellAwarded.add(seat);
        const team = seat % 2;
        room.game.meldPoints[team] = (room.game.meldPoints[team] || 0) + 20;
        const p = room.players.find(pl => pl.seat === seat);
        if (p) room.game.meldBanner = (room.game.meldBanner || '') + p.name + ' has Bell (+20). ';
      }
    }
  }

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

    if (room.game.tricksWon[0] + room.game.tricksWon[1] === 1) {
      room.game.showMelds = true;
    }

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
        room.game.dismissed = new Set();
        room.game.waitingForDismiss = true;
        broadcastState(code);
        return;
      }
      broadcastState(code);
      room.game.processing = false;
      setTimeout(() => maybeAITurn(code), 800);
    }, 2000);
    return;
  } else {
    room.game.current = (room.game.current + 1) % 4;
  }
  broadcastState(code);
  room.game.processing = false;
  setTimeout(() => maybeAITurn(code), 1200);
}

function maybeAITurn(code) {
  const room = rooms[code];
  if (!room || !room.game || room.game.processing) return;
  const currentPlayer = room.players.find(p => p.seat === room.game.current);
  if (!currentPlayer || !currentPlayer.isAI) return;

  if (room.game.phase === 'bid' || room.game.phase === 'bid2') {
    setTimeout(() => {
      if (!room.game) return;
      const hand = room.game.hands[currentPlayer.seat];
      if (room.game.phase === 'bid') {
        if (hasTrump(hand, room.game.upcard.suit) && Math.random() > 0.55) {
          room.game.trump = room.game.upcard.suit;
          room.game.trumpCaller = currentPlayer.seat;
          room.game.trumpMakerTeam = currentPlayer.team;
          room.game.phase = 'play';
          room.game.current = (room.game.dealer + 1) % 4;
          room.game.upcardVisible = false;
          room.game.meldClaimOpen = true;
          processMelds(room);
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
        const possible = SUITS.filter(s => s !== room.game.upcard.suit && hasTrump(hand, s));
        if (possible.length > 0 && Math.random() > 0.6) {
          const suit = possible[Math.floor(Math.random() * possible.length)];
          room.game.trump = suit;
          room.game.trumpCaller = currentPlayer.seat;
          room.game.trumpMakerTeam = currentPlayer.team;
          room.game.phase = 'play';
          room.game.current = (room.game.dealer + 1) % 4;
          room.game.meldClaimOpen = true;
          processMelds(room);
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
    trumpMakerTeam: null,
    phase: 'bid',
    current: (dealer + 1) % 4,
    dealer,
    trick: [],
    lastTrickWinner: null,
    showWinning: false,
    winningCard: null,
    tricksWon: [0, 0],
    captured: [[], []],
    meldPoints: [0, 0],
    melds: [[], [], [], []],
    showMelds: false,
    winningMeldTeam: null,
    showSummary: false,
    roundSummary: null,
    processing: false,
    waitingForDismiss: false,
    dismissed: new Set(),
    meldClaimOpen: false,
    firstCardsPlayed: new Set(),
    bellPlayed: {},
    bellAwarded: new Set(),
    claimedMeld: new Set(),
    claimedValid: new Set(),
    pendingShow: new Set(),
    meldBanner: '',
    shownMelds: [[], [], [], []]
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
  let cardPts = [0, 0];
  for (let team = 0; team < 2; team++) {
    for (const card of room.game.captured[team]) {
      cardPts[team] += getPoints(card, card.suit === trump);
    }
  }
  const lastWinnerTeam = room.game.lastTrickWinner % 2;
  const lastTrickPts = [0, 0];
  lastTrickPts[lastWinnerTeam] = 10;
  const meldPts = [room.game.meldPoints[0] || 0, room.game.meldPoints[1] || 0];
  const total = [cardPts[0] + lastTrickPts[0] + meldPts[0], cardPts[1] + lastTrickPts[1] + meldPts[1]];
  const tricks = room.game.tricksWon || [0, 0];
  const maker = room.game.trumpMakerTeam;
  let set = false;
  if (maker === 0 || maker === 1) {
    const opp = 1 - maker;
    if (total[maker] > total[opp]) {
      room.scores[0] += total[0];
      room.scores[1] += total[1];
    } else {
      room.scores[opp] += total[opp];
      set = true;
    }
  } else {
    room.scores[0] += total[0];
    room.scores[1] += total[1];
  }
  room.game.roundSummary = {
    tricks,
    cardPoints: cardPts,
    lastTrick: lastTrickPts,
    meld: meldPts,
    total,
    set,
    trumpMakerTeam: maker
  };
  room.game.showSummary = true;
}

function broadcastState(code) {
  const room = rooms[code];
  if (!room) return;
  room.players.forEach(p => {
    if (p.isAI) return;
    const state = {
      players: room.players.map(pl => ({ name: pl.name, seat: pl.seat, team: pl.team, isAI: !!pl.isAI, disconnected: !!pl.disconnected })),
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
      gameOver: room.scores[0] >= 500 || room.scores[1] >= 500,
      showMelds: !!room.game?.showMelds,
      melds: room.game?.melds || [[], [], [], []],
      meldPoints: room.game?.meldPoints || [0, 0],
      winningMeldTeam: room.game?.winningMeldTeam,
      roundSummary: room.game?.roundSummary || null,
      showSummary: !!room.game?.showSummary,
      waitingForDismiss: !!room.game?.waitingForDismiss,
      dismissedSeats: room.game?.dismissed ? Array.from(room.game.dismissed) : [],
      meldClaimOpen: !!room.game?.meldClaimOpen && !(room.game?.firstCardsPlayed && room.game.firstCardsPlayed.has(p.seat)),
      iClaimedMeld: room.game?.claimedMeld ? room.game.claimedMeld.has(p.seat) : false,
      iNeedShow: room.game?.pendingShow ? room.game.pendingShow.has(p.seat) : false,
      meldBanner: room.game?.meldBanner || '',
      shownMelds: room.game?.shownMelds || [[], [], [], []],
      testMode: !!room.testMode,
      allHands: room.testMode && room.game ? room.game.hands : null
    };
    io.to(p.id).emit('gameState', state);
  });
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
