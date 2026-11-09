const tmi = require('tmi.js');
const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

// Health-check endpoint for Uptime monitors & self-ping
app.get('/health', (req, res) => {
  res.status(200).send('OK - Co-working bot is awake!');
});

// ==========================================
// STATE MANAGEMENT
// ==========================================
// Keyed by username: { active: { text, done }, backlog: [], project: "", pomoEnd: null }
const users = {};

// Stream-wide Pomodoro State
const streamPomo = {
  running: false,
  mode: 'work', // 'work' or 'break'
  remainingSeconds: 25 * 60,
  workDuration: 25 * 60,
  breakDuration: 5 * 60
};

let currentTheme = 'cozy'; // Default theme: 'cozy', 'cyberpunk', 'minimal'

function ensureUser(username) {
  if (!users[username]) {
    users[username] = {
      active: null,
      backlog: [],
      project: '',
      pomoEnd: null
    };
  }
  return users[username];
}

function broadcastState() {
  io.emit('state_update', { users, streamPomo, currentTheme });
}

// ==========================================
// TWITCH CHAT CONNECTION
// ==========================================
const CHANNEL = process.env.TWITCH_CHANNEL;
const client = new tmi.Client({
  options: { debug: false },
  identity: {
    username: process.env.TWITCH_USERNAME,
    password: process.env.TWITCH_PASSWORD // oauth:xxxx...
  },
  channels: [CHANNEL]
});

client.connect().catch(console.error);

client.on('message', (channel, tags, message, self) => {
  if (self) return;

  const username = tags['display-name'] || tags.username;
  const isBroadcaster = tags.badges?.broadcaster === '1';
  const isMod = tags.mod || isBroadcaster;
  const msg = message.trim();
  const [rawCmd, ...args] = msg.split(' ');
  const cmd = rawCmd.toLowerCase();
  const argText = args.join(' ').trim();

  // 1. ADD / SET ACTIVE TASK (!task or !now)
  if ((cmd === '!task' || cmd === '!now') && argText) {
    const user = ensureUser(username);
    const parts = argText.split(';').map(s => s.trim()).filter(Boolean);
    user.active = { text: parts[0], done: false };
    if (parts.length > 1) {
      user.backlog.push(...parts.slice(1));
    }
    broadcastState();
    client.say(channel, `@${username} logged task: "${user.active.text}"`);
  }

  // 2. RENAME ACTIVE TASK (!rename)
  else if (cmd === '!rename' && argText) {
    const user = ensureUser(username);
    if (user.active) {
      user.active.text = argText;
      broadcastState();
      client.say(channel, `@${username} updated task to: "${argText}"`);
    }
  }

  // 3. QUEUE TASKS FOR LATER (!later / !soon)
  else if ((cmd === '!later' || cmd === '!soon') && argText) {
    const user = ensureUser(username);
    const parts = argText.split(';').map(s => s.trim()).filter(Boolean);
    if (cmd === '!later') {
      user.backlog.push(...parts);
    } else {
      user.backlog.unshift(...parts);
    }
    // If they have no active task yet, promote the first one automatically
    if (!user.active && user.backlog.length > 0) {
      user.active = { text: user.backlog.shift(), done: false };
    }
    broadcastState();
    client.say(channel, `@${username} queued ${parts.length} task(s)! (${user.backlog.length} in backlog)`);
  }

  // 4. MARK DONE OR ADVANCE QUEUE (!done / !done next)
  else if (cmd === '!done') {
    const user = users[username];
    if (user && user.active) {
      if (argText.toLowerCase() === 'next' && user.backlog.length > 0) {
        const finished = user.active.text;
        const nextTask = user.backlog.shift();
        user.active = { text: nextTask, done: false };
        client.say(channel, `🎉 @${username} finished "${finished}"! Now working on: "${nextTask}"`);
      } else {
        user.active.done = true;
        client.say(channel, `🎉 @${username} completed their task: "${user.active.text}"!`);
      }
      broadcastState();
    }
  }

  // 5. NEXT TASK FROM BACKLOG (!next)
  else if (cmd === '!next') {
    const user = ensureUser(username);
    if (user.backlog.length > 0) {
      const nextTask = user.backlog.shift();
      user.active = { text: nextTask, done: false };
      broadcastState();
      client.say(channel, `@${username} is now working on: "${nextTask}"`);
    } else {
      client.say(channel, `@${username}, your backlog is empty! Use !later <task> to add some.`);
    }
  }

  // 6. REMOVE / CLEAR TASK (!remove / !clear)
  else if (cmd === '!remove' || cmd === '!clear') {
    if (users[username]) {
      delete users[username];
      broadcastState();
      client.say(channel, `@${username}'s tasks have been cleared.`);
    }
  }

  // 7. SET PROJECT TAG (!project <name>)
  else if (cmd === '!project') {
    const user = ensureUser(username);
    user.project = argText;
    broadcastState();
    client.say(channel, argText ? `@${username} switched project to [${argText}]` : `@${username} cleared project tag.`);
  }

  // 8. PERSONAL VIEWER POMODORO (!pomo <minutes> [optional task])
  else if (cmd === '!pomo' && argText) {
    const [minStr, ...taskWords] = argText.split(' ');
    const minutes = parseInt(minStr, 10);
    if (!isNaN(minutes) && minutes > 0 && minutes <= 240) {
      const user = ensureUser(username);
      user.pomoEnd = Date.now() + minutes * 60 * 1000;
      const customTask = taskWords.join(' ').trim();
      if (customTask) {
        user.active = { text: customTask, done: false };
      } else if (!user.active) {
        user.active = { text: 'Focus Session', done: false };
      }
      broadcastState();
      client.say(channel, `⏳ @${username} started a ${minutes}m personal focus timer!`);
    }
  }

  // 9. MOD/STREAMER POMODORO CONTROLS (!startpomo [workMin] [breakMin], !pausepomo)
  else if (cmd === '!startpomo' && isMod) {
    const [wMin, bMin] = args.map(n => parseInt(n, 10));
    if (!isNaN(wMin) && wMin > 0) streamPomo.workDuration = wMin * 60;
    if (!isNaN(bMin) && bMin > 0) streamPomo.breakDuration = bMin * 60;
    streamPomo.mode = 'work';
    streamPomo.remainingSeconds = streamPomo.workDuration;
    streamPomo.running = true;
    broadcastState();
    client.say(channel, `🍅 Stream Pomodoro started! Time to focus for ${Math.round(streamPomo.workDuration / 60)} minutes.`);
  }

  else if (cmd === '!pausepomo' && isMod) {
    streamPomo.running = !streamPomo.running;
    broadcastState();
    client.say(channel, streamPomo.running ? `▶️ Stream Pomodoro resumed!` : `⏸️ Stream Pomodoro paused.`);
  }

  // 10. STREAMER THEME SWITCHER (!theme cozy | cyberpunk | minimal)
  else if (cmd === '!theme' && isBroadcaster && argText) {
    currentTheme = argText.toLowerCase();
    broadcastState();
    client.say(channel, `🎨 Overlay theme switched to: ${currentTheme}`);
  }
});

// ==========================================
// MASTER 1-SECOND TIMER LOOP
// ==========================================
setInterval(() => {
  let stateChanged = false;

  // 1. Tick Stream-wide Pomodoro
  if (streamPomo.running) {
    streamPomo.remainingSeconds--;
    if (streamPomo.remainingSeconds <= 0) {
      if (streamPomo.mode === 'work') {
        streamPomo.mode = 'break';
        streamPomo.remainingSeconds = streamPomo.breakDuration;
        if (CHANNEL) client.say(CHANNEL, `🔔 Work block complete! Take a ${Math.round(streamPomo.breakDuration / 60)}-minute break.`);
      } else {
        streamPomo.mode = 'work';
        streamPomo.remainingSeconds = streamPomo.workDuration;
        if (CHANNEL) client.say(CHANNEL, `🍅 Break is over! Starting a ${Math.round(streamPomo.workDuration / 60)}-minute focus session.`);
      }
      stateChanged = true;
    }
    io.emit('pomo_tick', streamPomo);
  }

  // 2. Check Personal Viewer Pomodoros
  const now = Date.now();
  for (const [user, data] of Object.entries(users)) {
    if (data.pomoEnd && now >= data.pomoEnd) {
      data.pomoEnd = null;
      stateChanged = true;
      if (CHANNEL) client.say(CHANNEL, `⏰ @${user}, your personal focus timer is up! Great job!`);
    }
  }

  if (stateChanged) broadcastState();
}, 1000);

// Send initial state whenever OBS overlay connects
io.on('connection', (socket) => {
  socket.emit('state_update', { users, streamPomo, currentTheme });
});

// Built-in Self-Ping every 10 minutes to help prevent idle sleep
if (process.env.PUBLIC_URL) {
  setInterval(() => {
    https.get(`${process.env.PUBLIC_URL}/health`, (res) => {
      console.log(`Keep-alive ping: ${res.statusCode}`);
    }).on('error', (err) => console.error('Keep-alive error:', err.message));
  }, 10 * 60 * 1000);
}

const PORT = process.env.PORT || 8000;
server.listen(PORT, () => console.log(`Co-working bot running on port ${PORT}`));