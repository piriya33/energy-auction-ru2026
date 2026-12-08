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
const TOTAL_ENERGY_PER_ROUND = 10;
const WORK_DURATION_SEC = 15;
const BID_DURATION_SEC = 20;

let timerInterval = null;

function createInitialState() {
  return {
    phase: 'LOBBY', // LOBBY | WORK | BID | RESULTS
    round: 1,
    timeLeft: 0,
    totalEnergy: TOTAL_ENERGY_PER_ROUND,
    issuerBalance: 0,
    issuerPrintedTotal: 0,
    issuerSwept: false,
    issuerBidPrice: 0,
    issuerUnitsWon: 0,
    ticker: 'สแกน QR เพื่อสร้างประเทศของคุณและเข้าร่วมห้อง',
    players: {}, // socketId -> { id, name, balance, earnedThisRound, energy, bid, frozen }
    history: [], // per-round summary
    lastResults: null
  };
}

let state = createInitialState();

function getPublicPlayers() {
  return Object.values(state.players)
    .map(p => ({
      id: p.id,
      name: p.name,
      balance: p.balance,
      earnedThisRound: p.earnedThisRound,
      energy: p.energy,
      hasBid: p.bid !== null,
      bid: state.phase === 'RESULTS' ? p.bid : null,
      frozen: p.frozen
    }))
    .sort((a, b) => b.balance - a.balance);
}

function broadcastState() {
  const playersList = getPublicPlayers();
  const totalStudentMoney = playersList.reduce((acc, p) => acc + p.balance, 0);
  const totalBidsCount = playersList.filter(p => p.hasBid).length;

  io.emit('state', {
    phase: state.phase,
    round: state.round,
    timeLeft: state.timeLeft,
    totalEnergy: state.totalEnergy,
    issuerBalance: state.issuerBalance,
    issuerPrintedTotal: state.issuerPrintedTotal,
    issuerSwept: state.issuerSwept,
    issuerBidPrice: state.issuerBidPrice,
    issuerUnitsWon: state.issuerUnitsWon,
    ticker: state.ticker,
    playerCount: playersList.length,
    totalStudentMoney,
    totalBidsCount,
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

  const unitsAvailable = state.totalEnergy;
  let remainingUnits = unitsAvailable;
  let issuerUnits = 0;

  // Build bid pool
  const bids = [];

  if (state.issuerSwept && state.issuerBalance >= 400) {
    const sweepUnits = Math.min(8, unitsAvailable);
    const bidPerUnit = Math.floor(state.issuerBalance / sweepUnits);
    state.issuerBidPrice = bidPerUnit;
    for (let i = 0; i < sweepUnits; i++) {
      bids.push({
        isIssuer: true,
        id: 'ISSUER',
        name: '🏛️ ผู้ออกเงินสำรอง (Magic Money)',
        amount: bidPerUnit
      });
    }
  }

  Object.values(state.players).forEach(p => {
    if (!p.frozen && p.bid !== null && p.bid > 0 && p.bid <= p.balance) {
      bids.push({
        isIssuer: false,
        id: p.id,
        name: p.name,
        amount: p.bid
      });
    }
  });

  // Sort highest bid first
  bids.sort((a, b) => b.amount - a.amount);

  const winners = bids.slice(0, remainingUnits);
  const clearingPrice = winners.length > 0 ? winners[winners.length - 1].amount : 0;

  const studentWinners = [];
  winners.forEach(w => {
    if (w.isIssuer) {
      issuerUnits += 1;
      state.issuerBalance = Math.max(0, state.issuerBalance - w.amount);
    } else {
      const p = state.players[w.id];
      if (p) {
        p.balance = Math.max(0, p.balance - w.amount);
        p.energy += 1;
        studentWinners.push({ name: p.name, amount: w.amount });
      }
    }
  });

  state.issuerUnitsWon = issuerUnits;

  const frozenNames = Object.values(state.players)
    .filter(p => p.frozen)
    .map(p => p.name);

  const summary = {
    round: state.round,
    clearingPrice,
    highestBid: winners.length > 0 ? winners[0].amount : 0,
    issuerUnitsWon: issuerUnits,
    studentUnitsWon: studentWinners.length,
    studentWinners,
    frozenNames,
    issuerPrinted: state.issuerPrintedTotal > 0
  };

  state.lastResults = summary;
  state.history.push(summary);

  if (issuerUnits > 0) {
    state.ticker = `⚡ ผู้ออกเงินสำรองกวาดพลังงานไป ${issuerUnits}/${unitsAvailable} หน่วย! ราคาพุ่งเป็น $${clearingPrice}/หน่วย`;
  } else {
    state.ticker = `✅ ปิดประมูลรอบ ${state.round} — ราคาพลังงานที่ชนะต่ำสุด: $${clearingPrice}/หน่วย`;
  }

  broadcastState();
}

// ============================================================================
// SOCKET EVENTS
// ============================================================================
io.on('connection', (socket) => {
  // Send immediate state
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
        bid: null,
        frozen: false
      };
    } else {
      state.players[socket.id].name = cleanName;
    }
    socket.emit('joined', { id: socket.id, name: cleanName });
    broadcastState();
  });

  // Student taps to work (real labor)
  socket.on('work_tap', () => {
    if (state.phase !== 'WORK') return;
    const p = state.players[socket.id];
    if (!p || p.frozen) return;
    // Cap per round so autoclickers can't break the demo ($60 max/round)
    if (p.earnedThisRound >= 60) return;
    p.balance += 2;
    p.earnedThisRound += 2;
    socket.emit('player_update', {
      balance: p.balance,
      earnedThisRound: p.earnedThisRound,
      energy: p.energy,
      frozen: p.frozen
    });
  });

  // Student submits bid
  socket.on('submit_bid', (amount) => {
    if (state.phase !== 'BID') return;
    const p = state.players[socket.id];
    if (!p || p.frozen) return;
    const val = Math.floor(Number(amount));
    if (isNaN(val) || val < 0 || val > p.balance) return;
    p.bid = val;
    socket.emit('bid_accepted', val);
    broadcastState();
  });

  // ---------------- HOST CONTROLS ----------------
  socket.on('host_start_work', () => {
    clearTimer();
    if (state.phase === 'RESULTS') {
      state.round += 1;
    }
    state.phase = 'WORK';
    state.issuerSwept = false;
    state.issuerBidPrice = 0;
    state.issuerUnitsWon = 0;
    Object.values(state.players).forEach(p => {
      p.earnedThisRound = 0;
      p.bid = null;
    });
    state.ticker = `รอบที่ ${state.round}: กดทำงานรัวๆ เพื่อผลิตสินค้าและสะสมเงินสำรอง! (${WORK_DURATION_SEC} วินาที)`;
    startCountdown(WORK_DURATION_SEC, () => {
      state.phase = 'BID';
      state.ticker = `หมดเวลาทำงาน! เปิดประมูลพลังงานจริง ${state.totalEnergy} หน่วย (${BID_DURATION_SEC} วินาที)`;
      startCountdown(BID_DURATION_SEC, () => {
        resolveAuction();
      });
    });
  });

  socket.on('host_open_bid', () => {
    clearTimer();
    state.phase = 'BID';
    state.ticker = `เปิดประมูลพลังงานจริง ${state.totalEnergy} หน่วย! ใส่ราคาที่ยอมจ่ายได้เลย`;
    startCountdown(BID_DURATION_SEC, () => {
      resolveAuction();
    });
  });

  socket.on('host_print_money', () => {
    state.issuerBalance += 5000;
    state.issuerPrintedTotal += 5000;
    state.issuerSwept = true;
    state.ticker = '🖨️ MAGIC MONEY COMPUTER: ผู้ออกเงินสำรองเสกหนี้พิมพ์เงินใหม่ +$5,000 เข้าสู่ระบบ!';
    io.emit('money_printed', { amount: 5000, total: state.issuerBalance });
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
        bid: null,
        frozen: false
      };
    });
    state = createInitialState();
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

// Periodically sync work progress to projector during WORK phase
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
