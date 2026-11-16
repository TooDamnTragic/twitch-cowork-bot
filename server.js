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
const users = {};

// Stream-wide Pomodoro State (Broadcaster Only)
const streamPomo = {
  running: false,
  mode: 'work', // 'work' or 'break'
  remainingSeconds: 0,
  workDuration: 25 * 60,
  breakDuration: 5 * 60
};

let isStreamLive = false;
let currentTheme = 'cozy'; // 'cozy', 'cyberpunk', 'minimal', 'retro'
const VALID_THEMES = ['cozy', 'cyberpunk', 'minimal', 'retro'];

const CHANNEL = (process.env.TWITCH_CHANNEL || '').trim().toLowerCase();

function ensureUser(username, isBroadcaster = false) {
  if (!users[username]) {
    users[username] = {
      active: null,
      completed: [],
      backlog: [],
      project: '',
      pomoRemaining: null,
      pomoPaused: false,
      isBroadcaster: isBroadcaster || username.toLowerCase() === CHANNEL
    };
  } else if (isBroadcaster) {
    users[username].isBroadcaster = true;
  }
  return users[username];
}

function resetStreamPomo() {
  streamPomo.running = false;
  streamPomo.mode = 'work';
  streamPomo.remainingSeconds = 0;
}

function broadcastState() {
  io.emit('state_update', { users, streamPomo, currentTheme, isStreamLive });
}

// ==========================================
// TWITCH LIVE STATUS CHECKER
// ==========================================
function checkStreamStatus() {
  if (!CHANNEL) return;

  https
    .get(`https://decapi.me/twitch/uptime/${encodeURIComponent(CHANNEL)}`, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        const text = body.trim().toLowerCase();
        const liveNow =
          text.length > 0 &&
          !text.includes('offline') &&
          !text.includes('unable') &&
          !text.includes('error');

        if (liveNow !== isStreamLive) {
          isStreamLive = liveNow;
          console.log(`Stream status changed: ${isStreamLive ? 'LIVE' : 'OFFLINE'}`);
          if (!isStreamLive) {
            resetStreamPomo();
          }
          broadcastState();
        }
      });
    })
    .on('error', (err) => {
      console.error('Stream status check error:', err.message);
    });
}

checkStreamStatus();
setInterval(checkStreamStatus, 45 * 1000);

// ==========================================
// TWITCH CHAT CONNECTION
// ==========================================
const client = new tmi.Client({
  options: { debug: false },
  identity: {
    username: (process.env.TWITCH_USERNAME || '').trim().toLowerCase(),
    password: (process.env.TWITCH_PASSWORD || '').trim()
  },
  channels: [CHANNEL]
});

client.connect().catch(console.error);

client.on('connected', () => {
  console.log(`Connected to Twitch IRC! Joined channel: "${CHANNEL}"`);
});

client.on('message', (channel, tags, message, self) => {
  if (self) return;

  const username = tags['display-name'] || tags.username;
  const isBroadcaster =
    tags.badges?.broadcaster === '1' ||
    (tags.username && tags.username.toLowerCase() === CHANNEL);

  const msg = message.trim();
  const [rawCmd, ...args] = msg.split(' ');
  const cmd = rawCmd.toLowerCase();
  const argText = args.join(' ').trim();

  // 0. HELP COMMAND (!pomo help or !taskhelp)
  if ((cmd === '!pomo' && argText.toLowerCase() === 'help') || cmd === '!taskhelp') {
    client.say(
      channel,
      `@${username} 📋 Tasks: !task <text> | !later <text> | !soon <text> | !queue | !settask <#> | !done | !skip | !remove [#] | !clear [done] || ⏳ Timers: !pomo <mins> [task] | !add_time <mins> | !pause | !play`
    );
    return;
  }

  // 1. ADD / SET ACTIVE TASK (!task or !now)
  if ((cmd === '!task' || cmd === '!now') && argText) {
    const user = ensureUser(username, isBroadcaster);
    const parts = argText.split(';').map(s => s.trim()).filter(Boolean);
    user.active = { text: parts[0], done: false };
    if (parts.length > 1) {
      user.backlog.push(...parts.slice(1));
    }
    broadcastState();
    client.say(channel, `@${username} logged active task: "${user.active.text}"`);
  }

  // 2. RENAME ACTIVE TASK (!rename)
  else if (cmd === '!rename' && argText) {
    const user = ensureUser(username, isBroadcaster);
    if (user.active) {
      user.active.text = argText;
      broadcastState();
      client.say(channel, `@${username} renamed active task to: "${argText}"`);
    } else {
      client.say(channel, `@${username}, you don't have an active task to rename! Use !task <text> first.`);
    }
  }

  // 3. QUEUE TASKS FOR LATER (!later / !soon)
  else if ((cmd === '!later' || cmd === '!soon') && argText) {
    const user = ensureUser(username, isBroadcaster);
    const parts = argText.split(';').map(s => s.trim()).filter(Boolean);
    if (cmd === '!later') {
      user.backlog.push(...parts);
    } else {
      user.backlog.unshift(...parts);
    }
    if (!user.active && user.backlog.length > 0) {
      user.active = { text: user.backlog.shift(), done: false };
    }
    broadcastState();
    client.say(channel, `@${username} added ${parts.length} task(s)! (${user.backlog.length} queued in backlog)`);
  }

  // 4. VIEW NUMBERED QUEUE (!queue)
  else if (cmd === '!queue') {
    const user = users[username];
    if (!user || (!user.active && user.backlog.length === 0)) {
      client.say(channel, `@${username}, your task list and queue are currently empty! Use !task <text> to start.`);
    } else {
      const currentStr = user.active
        ? `Active: "${user.active.text}"${user.active.done ? ' (Done)' : ''}`
        : 'Active: None';
      const queueStr = user.backlog.length > 0
        ? `Queue: ` + user.backlog.map((t, i) => `${i + 1}. ${t}`).join(' | ')
        : 'Queue: Empty';
      client.say(channel, `@${username} — ${currentStr} || ${queueStr}`);
    }
  }

  // 5. PICK / SET ACTIVE TASK BY NUMBER (!settask <#> or !pick <#>)
  else if ((cmd === '!settask' || cmd === '!pick') && argText) {
    const user = ensureUser(username, isBroadcaster);
    const index = parseInt(argText, 10) - 1;
    if (isNaN(index) || index < 0 || index >= user.backlog.length) {
      client.say(channel, `@${username}, invalid task number! Type !queue to see your numbered tasks.`);
    } else {
      const chosenTask = user.backlog.splice(index, 1)[0];
      if (user.active && !user.active.done) {
        user.backlog.unshift(user.active.text);
      }
      user.active = { text: chosenTask, done: false };
      broadcastState();
      client.say(channel, `@${username} switched active task to: "${chosenTask}"!`);
    }
  }

  // 6. COMPLETE CURRENT TASK & ADVANCE QUEUE (!done)
  else if (cmd === '!done') {
    const user = users[username];
    if (!user || !user.active) {
      client.say(channel, `@${username}, you don't have an active task right now!`);
      return;
    }

    const finishedText = user.active.text;
    if (!user.active.done) {
      user.completed.push(finishedText);
      if (user.completed.length > 3) user.completed.shift();
    }

    if (user.backlog.length > 0) {
      const nextTask = user.backlog.shift();
      user.active = { text: nextTask, done: false };
      client.say(channel, `🎉 @${username} completed "${finishedText}"! Now working on: "${nextTask}"`);
    } else {
      user.active.done = true;
      client.say(channel, `🎉 @${username} completed "${finishedText}"! You have no more tasks in your queue.`);
    }
    broadcastState();
  }

  // 7. SKIP CURRENT TASK WITHOUT MARKING DONE (!skip)
  else if (cmd === '!skip') {
    const user = users[username];
    if (!user || !user.active) {
      client.say(channel, `@${username}, you don't have an active task to skip!`);
      return;
    }

    const skippedText = user.active.text;
    if (user.backlog.length > 0) {
      const nextTask = user.backlog.shift();
      user.active = { text: nextTask, done: false };
      client.say(channel, `⏭️ @${username} skipped "${skippedText}". Now working on: "${nextTask}"`);
    } else {
      user.active = null;
      client.say(channel, `⏭️ @${username} skipped "${skippedText}". Your queue is now empty!`);
    }
    broadcastState();
  }

  // 8. REMOVE CURRENT TASK OR SPECIFIC QUEUE NUMBER (!remove or !remove <#>)
  else if (cmd === '!remove') {
    const user = users[username];
    if (!user) return;

    if (!argText) {
      if (user.active) {
        const removed = user.active.text;
        user.active = user.backlog.length > 0
          ? { text: user.backlog.shift(), done: false }
          : null;
        broadcastState();
        client.say(
          channel,
          user.active
            ? `🗑️ @${username} removed "${removed}". Next up: "${user.active.text}"`
            : `🗑️ @${username} removed active task "${removed}".`
        );
      } else {
        client.say(channel, `@${username}, you have no active task to remove.`);
      }
    } else {
      const index = parseInt(argText, 10) - 1;
      if (isNaN(index) || index < 0 || index >= user.backlog.length) {
        client.say(channel, `@${username}, invalid queue number! Use !queue to check your list.`);
      } else {
        const removed = user.backlog.splice(index, 1)[0];
        broadcastState();
        client.say(channel, `🗑️ @${username} removed task #${index + 1} ("${removed}") from their queue.`);
      }
    }
  }

  // 9. CLEAR COMMANDS (!clear, !clear done, !clear all)
  else if (cmd === '!clear') {
    const subCmd = argText.toLowerCase();

    if (subCmd === 'all' && isBroadcaster) {
      for (const key of Object.keys(users)) {
        delete users[key];
      }
      resetStreamPomo();
      broadcastState();
      client.say(channel, `🧹 @${username} reset the entire board and cleared all tasks and timers!`);
      return;
    }

    if (subCmd === 'done') {
      const user = users[username];
      if (user) {
        user.completed = [];
        if (user.active && user.active.done) {
          user.active = null;
        }
        broadcastState();
        client.say(channel, `🧹 @${username} cleared their completed tasks.`);
      }
      return;
    }

    if (isBroadcaster) {
      delete users[username];
      resetStreamPomo();
      broadcastState();
      client.say(channel, `🧹 @${username} cleared the stream timer and their own tasks.`);
    } else if (users[username]) {
      delete users[username];
      broadcastState();
      client.say(channel, `🧹 @${username} cleared all their tasks and timers.`);
    }
  }

  // 10. SET PROJECT TAG (!project <name>)
  else if (cmd === '!project') {
    const user = ensureUser(username, isBroadcaster);
    user.project = argText;
    broadcastState();
    client.say(
      channel,
      argText ? `@${username} set project tag to [${argText}]` : `@${username} cleared their project tag.`
    );
  }

  // 11. START PERSONAL VIEWER TIMER (!pomo <minutes> [optional task])
  else if (cmd === '!pomo' && argText) {
    const [minStr, ...taskWords] = argText.split(' ');
    const minutes = parseInt(minStr, 10);
    if (!isNaN(minutes) && minutes > 0 && minutes <= 240) {
      const user = ensureUser(username, isBroadcaster);
      user.pomoRemaining = minutes * 60;
      user.pomoPaused = false;

      const customTask = taskWords.join(' ').trim();
      if (customTask) {
        user.active = { text: customTask, done: false };
      } else if (!user.active) {
        user.active = { text: 'Focus Session', done: false };
      }
      broadcastState();
      client.say(channel, `⏳ @${username} started a ${minutes}m personal focus timer for "${user.active.text}"!`);
    } else {
      client.say(channel, `@${username}, use "!pomo <minutes> [task]" (1-240 mins) or "!pomo help" for commands.`);
    }
  }

  // 12. ADD TIME TO PERSONAL TIMER (!add_time <minutes>)
  else if (cmd === '!add_time' && argText) {
    const minutes = parseInt(argText.split(' ')[0], 10);
    if (!isNaN(minutes) && minutes > 0 && minutes <= 240) {
      const user = ensureUser(username, isBroadcaster);
      if (!user.active) {
        user.active = { text: 'Focus Session', done: false };
      } else if (user.active.done) {
        user.active.done = false;
      }
      user.pomoRemaining = (user.pomoRemaining || 0) + minutes * 60;
      user.pomoPaused = false;
      broadcastState();
      client.say(
        channel,
        `⏳ @${username} added ${minutes}m to their timer for "${user.active.text}"! (${Math.ceil(user.pomoRemaining / 60)}m total)`
      );
    } else {
      client.say(channel, `@${username}, please specify valid minutes (e.g., !add_time 15).`);
    }
  }

  // 13. PAUSE PERSONAL TIMER (!pause)
  else if (cmd === '!pause') {
    const user = users[username];
    if (user && user.pomoRemaining && !user.pomoPaused) {
      user.pomoPaused = true;
      broadcastState();
      client.say(channel, `⏸️ @${username} paused their personal timer (${Math.ceil(user.pomoRemaining / 60)}m remaining).`);
    }
  }

  // 14. PLAY / RESUME PERSONAL TIMER (!play / !resume / !unpause)
  else if (cmd === '!play' || cmd === '!resume' || cmd === '!unpause') {
    const user = users[username];
    if (user && user.pomoRemaining && user.pomoPaused) {
      user.pomoPaused = false;
      broadcastState();
      client.say(channel, `▶️ @${username} resumed their personal timer!`);
    }
  }

  // ==========================================
  // BROADCASTER-ONLY CONTROLS (ADMIN ONLY)
  // ==========================================
  else if (cmd === '!startpomo' && isBroadcaster) {
    if (!isStreamLive) {
      client.say(channel, `⚠️ @${username}, the stream appears offline—the main stream timer only runs while live!`);
      return;
    }
    const [wMin, bMin] = args.map(n => parseInt(n, 10));
    if (!isNaN(wMin) && wMin > 0) streamPomo.workDuration = wMin * 60;
    if (!isNaN(bMin) && bMin > 0) streamPomo.breakDuration = bMin * 60;
    streamPomo.mode = 'work';
    streamPomo.remainingSeconds = streamPomo.workDuration;
    streamPomo.running = true;
    broadcastState();
    client.say(channel, `🍅 Stream Focus Session started! Focusing for ${Math.round(streamPomo.workDuration / 60)} minutes.`);
  }

  else if (cmd === '!pausepomo' && isBroadcaster) {
    if (!isStreamLive) return;
    streamPomo.running = !streamPomo.running;
    broadcastState();
    client.say(channel, streamPomo.running ? `▶️ Stream Focus Session resumed!` : `⏸️ Stream Focus Session paused.`);
  }

  else if ((cmd === '!stop' || cmd === '!stoppomo') && isBroadcaster) {
    resetStreamPomo();
    if (users[username]) {
      users[username].pomoRemaining = null;
      users[username].pomoPaused = false;
    }
    broadcastState();
    client.say(channel, `🛑 @${username} stopped and cleared the broadcaster timer (viewer timers unaffected).`);
  }

  else if (cmd === '!theme' && isBroadcaster && argText) {
    const requestedTheme = argText.toLowerCase();
    if (VALID_THEMES.includes(requestedTheme)) {
      currentTheme = requestedTheme;
      broadcastState();
      client.say(channel, `🎨 Overlay theme switched to: ${currentTheme}`);
    } else {
      client.say(channel, `Available themes: ${VALID_THEMES.join(', ')}`);
    }
  }
});

// ==========================================
// MASTER 1-SECOND TIMER LOOP
// ==========================================
setInterval(() => {
  let stateChanged = false;

  if (streamPomo.running && isStreamLive) {
    streamPomo.remainingSeconds--;
    if (streamPomo.remainingSeconds <= 0) {
      if (streamPomo.mode === 'work') {
        streamPomo.mode = 'break';
        streamPomo.remainingSeconds = streamPomo.breakDuration;
        if (CHANNEL) client.say(CHANNEL, `🔔 Stream work block complete! Starting a ${Math.round(streamPomo.breakDuration / 60)}-minute break.`);
      } else {
        streamPomo.mode = 'work';
        streamPomo.remainingSeconds = streamPomo.workDuration;
        if (CHANNEL) client.say(CHANNEL, `🍅 Stream break is over! Starting a ${Math.round(streamPomo.workDuration / 60)}-minute focus session.`);
      }
      stateChanged = true;
    }
  }

  for (const [user, data] of Object.entries(users)) {
    if (data.pomoRemaining !== null && !data.pomoPaused) {
      data.pomoRemaining--;
      if (data.pomoRemaining <= 0) {
        data.pomoRemaining = null;
        data.pomoPaused = false;
        stateChanged = true;
        const currentTaskName = data.active ? data.active.text : 'Focus Session';
        if (CHANNEL) {
          client.say(
            CHANNEL,
            `⏰ @${user}, your timer for "${currentTaskName}" has ended! Type !add_time <mins> to keep working on this task, !done to complete it and start your next task, or !skip to move to the next task without completing.`
          );
        }
      }
    }
  }

  io.emit('pomo_tick', { streamPomo, users, isStreamLive });
  if (stateChanged) broadcastState();
}, 1000);

io.on('connection', (socket) => {
  socket.emit('state_update', { users, streamPomo, currentTheme, isStreamLive });
});

if (process.env.PUBLIC_URL) {
  setInterval(() => {
    https.get(`${process.env.PUBLIC_URL}/health`, (res) => {
      console.log(`Keep-alive ping: ${res.statusCode}`);
    }).on('error', (err) => console.error('Keep-alive error:', err.message));
  }, 10 * 60 * 1000);
}

const PORT = process.env.PORT || 10000;
server.listen(PORT, () => console.log(`Co-working bot running on port ${PORT}`));