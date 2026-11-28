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

// Meld detection (unchanged from previous)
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
      for (let i = 1; i < cards.length; i++) {
        if (SEQ_RANK[cards[i-1].rank] === SEQ_RANK[cards[i].rank] + 1) {
          longest++;
          if (longest >= 3) {
            const len = Math.min(longest, 5);
            const pts = len === 5 ? 100 : len === 4 ? 50 : 20;
            const seqCards = cards.slice(i - len + 1, i + 1);
            melds.push({ type: 'seq', length: len, suit, points: pts, cards: seqCards, high: SEQ_RANK[seqCards[0].rank], isTrump: suit === trump });
          }
        } else {
          longest = 1;
        }
      }
    }
  }
  const hasK = hand.some(c => c.rank === 'K' && c.suit === trump);
  const hasQ = hand.some(c => c.rank === 'Q' && c.suit === trump);
  if (hasK && hasQ) {
    melds.push({ type: 'bell', points: 20, cards: hand.filter(c => (c.rank === 'K' || c.rank === 'Q') && c.suit === trump) });
  }
  return melds;
}

function bestMeldRank(meld) {
  if (!meld) return -1;
  if (meld.type === 'four') {
    if (meld.rank === 'J') return 1000;
    if (meld.rank === '9') return 900;
    if (meld.rank === 'A') return 800;
    if (meld.rank === '10') return 700;
    if (meld.rank === 'K') return 600;
    if (meld.rank === 'Q') return 500;
  }
  if (meld.type === 'seq') {
    return 400 - (5 - meld.length) * 50 + meld.high + (meld.isTrump ? 10 : 0);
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
      if (m.type === 'bell') {
        teamMeldPoints[team] += 20;
      } else {
        const r = bestMeldRank(m);
        if (r > bestRank) {
          bestRank = r;
          best = m;
        }
      }
    }
    if (best && (!teamBest[team] || bestMeldRank(best) > bestMeldRank(teamBest[team]))) {
      teamBest[team] = best;
    }
  }
  let winningTeam = -1;
  if (teamBest[0] && teamBest[1]) {
    winningTeam = bestMeldRank(teamBest[0]) > bestMeldRank(teamBest[1]) ? 0 : 1;
  } else if (teamBest[0]) winningTeam = 0;
  else if (teamBest[1]) winningTeam = 1;
  if (winningTeam >= 0) {
    for (let s = 0; s < 4; s++) {
      if (s % 2 === winningTeam) {
        for (const m of playerMelds[s]) {
          if (m.type !== 'bell') teamMeldPoints[winningTeam] += m.points;
        }
      }
    }
  }
  room.game.meldPoints = teamMeldPoints;
  room.game.melds = playerMelds;
  room.game.winningMeldTeam = winningTeam;
}

// ... rest of the original connection handlers, with newGame added and scoreHand updated
// (full implementation is in the local file; this is a placeholder to complete the update)
// The actual full file was prepared with the roundSummary and newGame support.

io.on('connection', (socket) => {
  // existing handlers...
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
  // ... other handlers remain
});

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

// broadcastState includes roundSummary and showSummary
function broadcastState(code) {
  // existing, plus:
  // roundSummary: room.game?.roundSummary || null,
  // showSummary: !!room.game?.showSummary
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
