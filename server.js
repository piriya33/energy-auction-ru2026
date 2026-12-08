const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/host', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'host.html'));
});

app.get('/api/qr', async (req, res) => {
  const url = req.query.url || `${req.protocol}://${req.get('host')}`;
  try {
    const dataUrl = await QRCode.toDataURL(url, {
      width: 420,
      margin: 2,
      color: { dark: '#26282B', light: '#FAF8F5' }
    });
    res.json({ dataUrl, url });
  } catch (err) {
    res.status(500).json({ error: 'QR generation failed' });
  }
});

// ============================================================================
// GAME STATE
// ============================================================================
const WORK_DURATION_SEC = 15;
const BID_DURATION_SEC = 25;

let timerInterval = null;

function createInitialState() {
  return {
    phase: 'LOBBY', // LOBBY | WORK | BID | RESULTS
    round: 1,
    timeLeft: 0,
    totalEnergy: 10, // Host can toggle 5 / 10 / 20 units
    issuerBalance: 0,
    issuerPrintedTotal: 0,
    issuerBids: [], // Array of individual bids placed naturally (+1 unit per click/P)
    issuerUnitsWon: 0,
    ticker: 'สแกน QR เพื่อสร้างประเทศของคุณและเข้าร่วมห้อง',
    players: {}, // socketId -> { id, name, balance, earnedThisRound, energy, bid, bidTime, frozen }
    history: [],
    lastResults: null
  };
}

let state = createInitialState();

// Build live sorted order book (visible during BID and RESULTS!)
function buildOrderBook() {
  const entries = [];

  (state.issuerBids || []).forEach((b, i) => {
    entries.push({
      isIssuer: true,
      id: `ISSUER_${i}`,
      name: `🏛️ ผู้ออกเงินสำรอง`,
      amount: b.amount,
      bidTime: b.bidTime
    });
  });

  Object.values(state.players).forEach(p => {
    if (!p.frozen && p.bid !== null && p.bid > 0 && p.bid <= p.balance) {
      entries.push({
        isIssuer: false,
        id: p.id,
        name: p.name,
        amount: p.bid,
        bidTime: p.bidTime || Date.now()
      });
    }
  });

  // Highest bid first; earlier timestamp breaks ties
  entries.sort((a, b) => b.amount - a.amount || a.bidTime - b.bidTime);
  return entries;
}

function getTapValue(p) {
  if (state.round <= 1) return 2; // Round 1: everyone starts equal ($2/tap)
  return p.hasPower ? 4 : 1;      // Won Energy -> 2x Boom ($4/tap) | Missed Energy -> Blackout ($1/tap)
}

function getPublicPlayers() {
  return Object.values(state.players)
    .map(p => ({
      id: p.id,
      name: p.name,
      balance: p.balance,
      earnedThisRound: p.earnedThisRound,
      energy: p.energy,
      hasPower: p.hasPower,
      tapValue: getTapValue(p),
      hasBid: p.bid !== null && p.bid > 0,
      bid: p.bid,
      frozen: p.frozen
    }))
    .sort((a, b) => b.energy - a.energy || b.balance - a.balance);
}

function broadcastState() {
  const playersList = getPublicPlayers();
  const totalStudentMoney = playersList.reduce((acc, p) => acc + p.balance, 0);
  const totalBidsCount = playersList.filter(p => p.hasBid).length;

  const orderBook = (state.phase === 'BID' || state.phase === 'RESULTS') ? buildOrderBook() : [];
  const cutoffIndex = state.totalEnergy - 1;
  const cutoffPrice = orderBook.length >= state.totalEnergy
    ? orderBook[cutoffIndex].amount
    : (orderBook.length > 0 ? orderBook[orderBook.length - 1].amount : 0);

  io.emit('state', {
    phase: state.phase,
    round: state.round,
    timeLeft: state.timeLeft,
    totalEnergy: state.totalEnergy,
    issuerBalance: state.issuerBalance,
    issuerPrintedTotal: state.issuerPrintedTotal,
    issuerSwept: (state.issuerBids || []).length > 0,
    issuerBidsCount: (state.issuerBids || []).length,
    issuerUnitsWon: state.issuerUnitsWon,
    ticker: state.ticker,
    playerCount: playersList.length,
    totalStudentMoney,
    totalBidsCount,
    cutoffPrice,
    orderBook: orderBook.slice(0, state.totalEnergy + 6), // Top winning slots + runners-up
    players: playersList,
    history: state.history,
    lastResults: state.lastResults
  });
}

function clearTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function startCountdown(seconds, onComplete) {
  clearTimer();
  state.timeLeft = seconds;
  broadcastState();
  timerInterval = setInterval(() => {
    state.timeLeft -= 1;
    if (state.timeLeft <= 0) {
      state.timeLeft = 0;
      clearTimer();
      if (onComplete) onComplete();
    } else {
      io.emit('tick', state.timeLeft);
    }
  }, 1000);
}

function resolveAuction() {
  clearTimer();
  state.phase = 'RESULTS';

  const orderBook = buildOrderBook();
  const winners = orderBook.slice(0, state.totalEnergy);
  const clearingPrice = winners.length > 0 ? winners[winners.length - 1].amount : 0;

  let issuerUnits = 0;
  const studentWinners = [];
  const winnerIds = new Set();

  winners.forEach(w => {
    if (w.isIssuer) {
      issuerUnits += 1;
      state.issuerBalance = Math.max(0, state.issuerBalance - w.amount);
    } else {
      const p = state.players[w.id];
      if (p) {
        p.balance = Math.max(0, p.balance - w.amount);
        p.energy += 1;
        winnerIds.add(p.id);
        studentWinners.push({ name: p.name, amount: w.amount });
      }
    }
  });

  // Update power status for NEXT round (Winners get 2x boom, Losers suffer Blackout!)
  let blackoutCount = 0;
  Object.values(state.players).forEach(p => {
    p.hasPower = winnerIds.has(p.id);
    if (!p.hasPower) blackoutCount += 1;
  });

  state.issuerUnitsWon = issuerUnits;

  const frozenNames = Object.values(state.players)
    .filter(p => p.frozen)
    .map(p => p.name);

  const summary = {
    round: state.round,
    totalEnergy: state.totalEnergy,
    clearingPrice,
    highestBid: winners.length > 0 ? winners[0].amount : 0,
    issuerUnitsWon: issuerUnits,
    studentUnitsWon: studentWinners.length,
    blackoutCount,
    studentWinners,
    frozenNames,
    issuerPrinted: state.issuerPrintedTotal > 0
  };

  state.lastResults = summary;
  state.history.push(summary);

  if (issuerUnits > 0) {
    state.ticker = `⚡ ผู้ออกเงินสำรองกวาดไป ${issuerUnits}/${state.totalEnergy} หน่วย! ราคาพุ่ง $${clearingPrice} — อีก ${blackoutCount} ประเทศไฟดับขาดพลังงาน!`;
  } else {
    state.ticker = `✅ ปิดรอบ ${state.round} ราคา $${clearingPrice} — ผู้ชนะ ${studentWinners.length} ประเทศได้โบนัสผลิต 2x รอบหน้า (${blackoutCount} ประเทศไฟดับเหลือ 0.5x)`;
  }

  broadcastState();
}

// ============================================================================
// SOCKET EVENTS
// ============================================================================
io.on('connection', (socket) => {
  broadcastState();

  socket.on('join', (rawName) => {
    const cleanName = String(rawName || '').trim().slice(0, 22);
    if (!cleanName) return;
    if (!state.players[socket.id]) {
      state.players[socket.id] = {
        id: socket.id,
        name: cleanName,
        balance: 0,
        earnedThisRound: 0,
        energy: 0,
        hasPower: null,
        bid: null,
        bidTime: null,
        frozen: false
      };
    } else {
      state.players[socket.id].name = cleanName;
    }
    socket.emit('joined', { id: socket.id, name: cleanName });
    broadcastState();
  });

  socket.on('work_tap', () => {
    if (state.phase !== 'WORK') return;
    const p = state.players[socket.id];
    if (!p || p.frozen) return;
    const tv = getTapValue(p);
    const maxCap = tv * 120;
    if (p.earnedThisRound >= maxCap) return;
    p.balance += tv;
    p.earnedThisRound += tv;
    socket.emit('player_update', {
      balance: p.balance,
      earnedThisRound: p.earnedThisRound,
      energy: p.energy,
      hasPower: p.hasPower,
      tapValue: tv,
      frozen: p.frozen
    });
  });

  // Live bidding: students can raise their offer anytime before timer hits 0!
  socket.on('submit_bid', (amount) => {
    if (state.phase !== 'BID') return;
    const p = state.players[socket.id];
    if (!p || p.frozen) return;
    const val = Math.floor(Number(amount));
    if (isNaN(val) || val <= 0 || val > p.balance) return;
    p.bid = val;
    p.bidTime = Date.now();
    socket.emit('bid_accepted', val);
    broadcastState();
  });

  // ---------------- HOST CONTROLS ----------------
  socket.on('host_set_energy', (count) => {
    const n = parseInt(count, 10);
    if ([3, 5, 10, 20].includes(n)) {
      state.totalEnergy = n;
      broadcastState();
    }
  });

  socket.on('host_start_work', () => {
    clearTimer();
    if (state.phase === 'RESULTS') {
      state.round += 1;
    }
    state.phase = 'WORK';
    state.issuerBids = [];
    state.issuerUnitsWon = 0;
    Object.values(state.players).forEach(p => {
      p.earnedThisRound = 0;
      p.bid = null;
      p.bidTime = null;
    });
    state.ticker = `รอบที่ ${state.round}: กดทำงานรัวๆ เพื่อผลิตสินค้าจริงหาเงินสำรอง! (${WORK_DURATION_SEC} วินาที)`;
    startCountdown(WORK_DURATION_SEC, () => {
      state.phase = 'BID';
      state.ticker = `🔥 เปิดประมูลสด! พลังงานมีแค่ ${state.totalEnergy} หน่วย — เกทับกันได้จนกว่าจะหมดเวลา!`;
      startCountdown(BID_DURATION_SEC, () => {
        resolveAuction();
      });
    });
  });

  socket.on('host_open_bid', () => {
    clearTimer();
    state.phase = 'BID';
    state.ticker = `🔥 เปิดประมูลสด! พลังงานมีแค่ ${state.totalEnergy} หน่วย — เกทับกันได้จนกว่าจะหมดเวลา!`;
    startCountdown(BID_DURATION_SEC, () => {
      resolveAuction();
    });
  });

  // Natural incremental bid: each click (or key 'P') prints just enough to outbid #1 and bids for +1 Energy unit!
  socket.on('host_print_money', () => {
    const currentBook = buildOrderBook();
    const studentTop = currentBook.filter(e => !e.isIssuer)[0]?.amount || 0;
    const bookTop = currentBook[0]?.amount || 0;
    const bidAmount = Math.max(60, Math.max(studentTop, bookTop) + 20);

    state.issuerBalance += bidAmount;
    state.issuerPrintedTotal += bidAmount;
    state.issuerBids.push({ amount: bidAmount, bidTime: Date.now() });

    state.ticker = `🏛️ ผู้ออกเงินสำรองยื่นประมูลเพิ่ม 1 หน่วยที่ $${bidAmount.toLocaleString()} (รวม ${state.issuerBids.length} หน่วย)`;
    io.emit('money_printed', { amount: bidAmount, total: state.issuerPrintedTotal });
    broadcastState();
  });

  socket.on('host_toggle_freeze', (targetId) => {
    const target = state.players[targetId];
    if (!target) return;
    target.frozen = !target.frozen;
    if (target.frozen) {
      target.bid = null;
      state.ticker = `❄️ อายัดบัญชีประเทศ "${target.name}" ($${target.balance}) — เงินยังอยู่ครบ แค่กดใช้ไม่ได้!`;
      io.to(target.id).emit('you_are_frozen', { name: target.name, balance: target.balance });
    } else {
      state.ticker = `🔓 ปลดอายัดบัญชีประเทศ "${target.name}" แล้ว`;
    }
    broadcastState();
  });

  socket.on('host_freeze_top', () => {
    const candidates = Object.values(state.players)
      .filter(p => !p.frozen)
      .sort((a, b) => b.balance - a.balance);
    if (candidates.length === 0) return;
    const target = candidates[0];
    target.frozen = true;
    target.bid = null;
    state.ticker = `❄️ อายัดบัญชีประเทศ "${target.name}" ($${target.balance}) — เงินยังอยู่ครบ แค่กดใช้ไม่ได้!`;
    io.to(target.id).emit('you_are_frozen', { name: target.name, balance: target.balance });
    broadcastState();
  });

  socket.on('host_unfreeze_all', () => {
    Object.values(state.players).forEach(p => { p.frozen = false; });
    state.ticker = '🔓 ปลดอายัดทุกบัญชีเรียบร้อยแล้ว';
    broadcastState();
  });

  socket.on('host_resolve_now', () => {
    resolveAuction();
  });

  socket.on('host_reset', () => {
    clearTimer();
    const keepPlayers = {};
    Object.values(state.players).forEach(p => {
      keepPlayers[p.id] = {
        id: p.id,
        name: p.name,
        balance: 0,
        earnedThisRound: 0,
        energy: 0,
        hasPower: null,
        bid: null,
        bidTime: null,
        frozen: false
      };
    });
    const oldEnergy = state.totalEnergy;
    state = createInitialState();
    state.totalEnergy = oldEnergy;
    state.players = keepPlayers;
    broadcastState();
  });

  socket.on('disconnect', () => {
    if (state.players[socket.id]) {
      delete state.players[socket.id];
      broadcastState();
    }
  });
});

setInterval(() => {
  if (state.phase === 'WORK') {
    broadcastState();
  }
}, 600);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Energy Auction running on http://localhost:${PORT}`);
  console.log(`Host Projector Screen: http://localhost:${PORT}/host`);
});
