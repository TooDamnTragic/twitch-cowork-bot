const tmi = require('tmi.js');
const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

app.get('/health', (req, res) => {
  res.status(200).send('OK - SuperSourBot is awake!');
});

// ==========================================
// STATE MANAGEMENT
// ==========================================
const users = {};

// Stream-wide Pomodoro State (Broadcaster Controlled)
const streamPomo = {
  running: false,
  mode: 'work', // 'work' or 'break'
  remainingSeconds: 0,
  totalSeconds: 25 * 60,
  workDuration: 25 * 60,
  breakDuration: 5 * 60,
  currentCycle: 1,
  totalCycles: 4
};

let isStreamLive = false;
let currentTheme = 'glass'; // Default: 'glass' (Super Sweet frosted look), plus 'cozy', 'cyberpunk', 'minimal', 'retro'
const VALID_THEMES = ['glass', 'cozy', 'cyberpunk', 'minimal', 'retro'];

const CHANNEL = (process.env.TWITCH_CHANNEL || '').trim().toLowerCase();

function ensureUser(username, isBroadcaster = false) {
  if (!users[username]) {
    users[username] = {
      active: null,
      completed: [],
      backlog: [],
      pomoRemaining: null,
      pomoPaused: false,
      isBroadcaster: isBroadcaster || username.toLowerCase() === CHANNEL,
      updatedAt: Date.now()
    };
  } else {
    if (isBroadcaster) users[username].isBroadcaster = true;
    users[username].updatedAt = Date.now();
  }
  return users[username];
}

function resetStreamPomo() {
  streamPomo.running = false;
  streamPomo.mode = 'work';
  streamPomo.remainingSeconds = 0;
  streamPomo.totalSeconds = streamPomo.workDuration;
  streamPomo.currentCycle = 1;
}

function broadcastState() {
  io.emit('state_update', { users, streamPomo, currentTheme, isStreamLive });
}

// Triggers the smooth bottom-left pop-up toast card on the OBS overlay
function triggerUserPopup(username, actionLabel = 'My Tasks') {
  const user = users[username];
  if (!user) return;
  io.emit('user_popup', {
    username,
    actionLabel,
    active: user.active,
    backlog: user.backlog,
    completedCount: user.completed.length,
    pomoRemaining: user.pomoRemaining
  });
}

function triggerHelpPopup() {
  io.emit('help_popup');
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
  console.log(`SuperSourBot connected to Twitch IRC! Joined channel: "${CHANNEL}"`);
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

  // ------------------------------------------
  // 0. HELP COMMAND (!help, !sour help, !pomo help)
  // ------------------------------------------
  if (
    cmd === '!taskhelp' ||
    ((cmd === '!sour' || cmd === '!pomo' || cmd === '!help') &&
      (!argText || argText.toLowerCase() === 'help'))
  ) {
    triggerHelpPopup();
    client.say(
      channel,
      `@${username} ✨ SuperSourBot Commands — Simple: !task <task>, !done | Advanced: !now <task>, !later <task>, !backlog, !next, !edit <task>, !remove, !clear | Timer: !sour pomo <mins>`
    );
    return;
  }

  // ------------------------------------------
  // 1. !task <text> (Super Sweet behavior: sets active if empty, otherwise adds to backlog)
  // ------------------------------------------
  if (cmd === '!task' && argText) {
    const user = ensureUser(username, isBroadcaster);
    const parts = argText.split(';').map((s) => s.trim()).filter(Boolean);

    if (!user.active || user.active.done) {
      user.active = { text: parts[0], done: false };
      if (parts.length > 1) {
        user.backlog.push(...parts.slice(1));
      }
      broadcastState();
      triggerUserPopup(username, 'Task Added');
      client.say(channel, `✨ @${username} added task: "${user.active.text}"`);
    } else {
      user.backlog.push(...parts);
      broadcastState();
      triggerUserPopup(username, 'Added to Backlog');
      client.say(
        channel,
        `📝 @${username} queued "${parts.join(', ')}" in backlog! (${user.backlog.length} waiting)`
      );
    }
  }

  // ------------------------------------------
  // 2. !now <text> (Immediately sets active task; moves current active to top of backlog)
  // ------------------------------------------
  else if (cmd === '!now' && argText) {
    const user = ensureUser(username, isBroadcaster);
    const parts = argText.split(';').map((s) => s.trim()).filter(Boolean);

    if (user.active && !user.active.done) {
      user.backlog.unshift(user.active.text);
    }
    user.active = { text: parts[0], done: false };
    if (parts.length > 1) {
      user.backlog.push(...parts.slice(1));
    }
    broadcastState();
    triggerUserPopup(username, 'Active Task Updated');
    client.say(channel, `⚡ @${username} is now working on: "${user.active.text}"`);
  }

  // ------------------------------------------
  // 3. !later <text> / !soon <text> (Adds task(s) to backlog)
  // ------------------------------------------
  else if ((cmd === '!later' || cmd === '!soon') && argText) {
    const user = ensureUser(username, isBroadcaster);
    const parts = argText.split(';').map((s) => s.trim()).filter(Boolean);

    if (cmd === '!later') {
      user.backlog.push(...parts);
    } else {
      user.backlog.unshift(...parts);
    }

    if (!user.active || user.active.done) {
      user.active = { text: user.backlog.shift(), done: false };
    }
    broadcastState();
    triggerUserPopup(username, 'Backlog Updated');
    client.say(
      channel,
      `📌 @${username} added ${parts.length} task(s) to backlog! (${user.backlog.length} queued)`
    );
  }

  // ------------------------------------------
  // 4. !backlog / !queue (Shows active + backlog in chat AND pops up "My Tasks" card on overlay)
  // ------------------------------------------
  else if (cmd === '!backlog' || cmd === '!queue') {
    const user = users[username];
    if (!user || (!user.active && user.backlog.length === 0)) {
      client.say(channel, `@${username}, your task list is empty! Use !task <text> to add one.`);
    } else {
      triggerUserPopup(username, 'My Tasks');
      const currentStr = user.active
        ? `Active: "${user.active.text}"${user.active.done ? ' ✓' : ''}`
        : 'Active: None';
      const backlogStr =
        user.backlog.length > 0
          ? `Backlog: ` + user.backlog.map((t, i) => `${i + 1}. ${t}`).join(' | ')
          : 'Backlog: Empty';
      client.say(channel, `📋 @${username} — ${currentStr} || ${backlogStr}`);
    }
  }

  // ------------------------------------------
  // 5. !done (Completes current task, logs ✓ on main list, promotes next backlog item)
  // ------------------------------------------
  else if (cmd === '!done') {
    const user = users[username];
    if (!user || !user.active || user.active.done) {
      client.say(channel, `@${username}, you don't have an active task to complete!`);
      return;
    }

    const finishedText = user.active.text;
    user.completed.push(finishedText);
    if (user.completed.length > 4) user.completed.shift();

    if (user.backlog.length > 0) {
      const nextTask = user.backlog.shift();
      user.active = { text: nextTask, done: false };
      broadcastState();
      triggerUserPopup(username, 'Task Completed!');
      client.say(
        channel,
        `🎉 @${username} completed "${finishedText}"! Up next: "${nextTask}"`
      );
    } else {
      user.active = { text: finishedText, done: true };
      broadcastState();
      triggerUserPopup(username, 'All Tasks Done!');
      client.say(
        channel,
        `🎉 @${username} completed "${finishedText}"! Backlog is empty.`
      );
    }
  }

  // ------------------------------------------
  // 6. !next / !skip (Moves to next backlog task without checking off current)
  // ------------------------------------------
  else if (cmd === '!next' || cmd === '!skip') {
    const user = users[username];
    if (!user || !user.active) {
      client.say(channel, `@${username}, you don't have an active task to skip!`);
      return;
    }

    const skippedText = user.active.text;
    if (user.backlog.length > 0) {
      const nextTask = user.backlog.shift();
      user.active = { text: nextTask, done: false };
      broadcastState();
      triggerUserPopup(username, 'Next Task');
      client.say(channel, `⏭️ @${username} moved from "${skippedText}" to "${nextTask}"`);
    } else {
      user.active = null;
      broadcastState();
      triggerUserPopup(username, 'Task Skipped');
      client.say(channel, `⏭️ @${username} cleared "${skippedText}". Backlog is empty!`);
    }
  }

  // ------------------------------------------
  // 7. !edit <text> / !rename <text> (Edits active task)
  // ------------------------------------------
  else if ((cmd === '!edit' || cmd === '!rename') && argText) {
    const user = ensureUser(username, isBroadcaster);
    if (user.active && !user.active.done) {
      user.active.text = argText;
      broadcastState();
      triggerUserPopup(username, 'Task Edited');
      client.say(channel, `✏️ @${username} updated active task to: "${argText}"`);
    } else {
      user.active = { text: argText, done: false };
      broadcastState();
      triggerUserPopup(username, 'Task Added');
      client.say(channel, `✨ @${username} set active task to: "${argText}"`);
    }
  }

  // ------------------------------------------
  // 8. !pick <#> / !settask <#> (Promotes a numbered backlog task to active)
  // ------------------------------------------
  else if ((cmd === '!pick' || cmd === '!settask') && argText) {
    const user = ensureUser(username, isBroadcaster);
    const index = parseInt(argText, 10) - 1;
    if (isNaN(index) || index < 0 || index >= user.backlog.length) {
      client.say(channel, `@${username}, invalid backlog number! Type !backlog to see your list.`);
    } else {
      const chosenTask = user.backlog.splice(index, 1)[0];
      if (user.active && !user.active.done) {
        user.backlog.unshift(user.active.text);
      }
      user.active = { text: chosenTask, done: false };
      broadcastState();
      triggerUserPopup(username, 'Switched Active Task');
      client.say(channel, `⚡ @${username} switched active task to: "${chosenTask}"!`);
    }
  }

  // ------------------------------------------
  // 9. !remove [#] (Removes active task or numbered backlog task)
  // ------------------------------------------
  else if (cmd === '!remove') {
    const user = users[username];
    if (!user) return;

    if (!argText) {
      if (user.active) {
        const removed = user.active.text;
        user.active =
          user.backlog.length > 0 ? { text: user.backlog.shift(), done: false } : null;
        broadcastState();
        triggerUserPopup(username, 'Task Removed');
        client.say(
          channel,
          user.active
            ? `🗑️ @${username} removed "${removed}". Next: "${user.active.text}"`
            : `🗑️ @${username} removed "${removed}".`
        );
      }
    } else {
      const index = parseInt(argText, 10) - 1;
      if (isNaN(index) || index < 0 || index >= user.backlog.length) {
        client.say(channel, `@${username}, invalid backlog number! Use !backlog to check.`);
      } else {
        const removed = user.backlog.splice(index, 1)[0];
        broadcastState();
        triggerUserPopup(username, 'Backlog Item Removed');
        client.say(channel, `🗑️ @${username} removed backlog #${index + 1} ("${removed}").`);
      }
    }
  }

  // ------------------------------------------
  // 10. !clear [done|all]
  // ------------------------------------------
  else if (cmd === '!clear') {
    const subCmd = argText.toLowerCase();

    if (subCmd === 'all' && isBroadcaster) {
      for (const key of Object.keys(users)) {
        delete users[key];
      }
      resetStreamPomo();
      broadcastState();
      client.say(channel, `🧹 @${username} cleared the entire task board!`);
      return;
    }

    if (subCmd === 'done') {
      const user = users[username];
      if (user) {
        user.completed = [];
        if (user.active && user.active.done) user.active = null;
        broadcastState();
        triggerUserPopup(username, 'Cleared Completed');
        client.say(channel, `🧹 @${username} cleared their completed tasks.`);
      }
      return;
    }

    if (users[username]) {
      delete users[username];
      broadcastState();
      io.emit('user_cleared', { username });
      client.say(channel, `🧹 @${username} cleared all their tasks.`);
    }
  }

  // ------------------------------------------
  // 11. PERSONAL TIMER: !sour pomo <mins> [task] OR !pomo <mins> [task]
  // ------------------------------------------
  else if (
    (cmd === '!pomo' && argText) ||
    (cmd === '!sour' && args[0] && args[0].toLowerCase() === 'pomo')
  ) {
    const timerArgs = cmd === '!sour' ? args.slice(1) : args;
    const minutes = timerArgs[0] ? parseInt(timerArgs[0], 10) : 25;
    const customTask = timerArgs.slice(1).join(' ').trim();

    if (!isNaN(minutes) && minutes > 0 && minutes <= 240) {
      const user = ensureUser(username, isBroadcaster);
      user.pomoRemaining = minutes * 60;
      user.pomoPaused = false;

      if (customTask) {
        if (user.active && !user.active.done) {
          user.backlog.unshift(user.active.text);
        }
        user.active = { text: customTask, done: false };
      } else if (!user.active || user.active.done) {
        user.active = { text: 'Focus Session', done: false };
      }
      broadcastState();
      triggerUserPopup(username, `Timer Started (${minutes}m)`);
      client.say(
        channel,
        `❤️ @${username} started a ${minutes}m timer for "${user.active.text}"!`
      );
    } else {
      client.say(channel, `@${username}, use "!sour pomo <minutes> [task]" (1–240 mins).`);
    }
  }

  // ------------------------------------------
  // 12. !add_time <mins>, !pause, !play
  // ------------------------------------------
  else if (cmd === '!add_time' && argText) {
    const minutes = parseInt(argText.split(' ')[0], 10);
    if (!isNaN(minutes) && minutes > 0 && minutes <= 240) {
      const user = ensureUser(username, isBroadcaster);
      if (!user.active) user.active = { text: 'Focus Session', done: false };
      user.active.done = false;
      user.pomoRemaining = (user.pomoRemaining || 0) + minutes * 60;
      user.pomoPaused = false;
      broadcastState();
      triggerUserPopup(username, `+${minutes}m Added`);
      client.say(
        channel,
        `⏳ @${username} added ${minutes}m! (${Math.ceil(user.pomoRemaining / 60)}m total)`
      );
    }
  } else if (cmd === '!pause') {
    const user = users[username];
    if (user && user.pomoRemaining && !user.pomoPaused) {
      user.pomoPaused = true;
      broadcastState();
      client.say(channel, `⏸️ @${username} paused their personal timer.`);
    }
  } else if (cmd === '!play' || cmd === '!resume') {
    const user = users[username];
    if (user && user.pomoRemaining && user.pomoPaused) {
      user.pomoPaused = false;
      broadcastState();
      client.say(channel, `▶️ @${username} resumed their personal timer!`);
    }
  }

  // ==========================================
  // BROADCASTER-ONLY STREAM POMODORO & THEME CONTROLS
  // ==========================================
  else if (cmd === '!startpomo' && isBroadcaster) {
    const [wMin, bMin, cycles] = args.map((n) => parseInt(n, 10));
    if (!isNaN(wMin) && wMin > 0) streamPomo.workDuration = wMin * 60;
    if (!isNaN(bMin) && bMin > 0) streamPomo.breakDuration = bMin * 60;
    if (!isNaN(cycles) && cycles > 0) streamPomo.totalCycles = cycles;

    streamPomo.currentCycle = 1;
    streamPomo.mode = 'work';
    streamPomo.remainingSeconds = streamPomo.workDuration;
    streamPomo.totalSeconds = streamPomo.workDuration;
    streamPomo.running = true;
    broadcastState();
    client.say(
      channel,
      `🍅 Pomo 1 / ${streamPomo.totalCycles} Focus started! (${Math.round(streamPomo.workDuration / 60)}m)`
    );
  } else if (cmd === '!pausepomo' && isBroadcaster) {
    streamPomo.running = !streamPomo.running;
    broadcastState();
    client.say(channel, streamPomo.running ? `▶️ Stream Pomo resumed!` : `⏸️ Stream Pomo paused.`);
  } else if ((cmd === '!stop' || cmd === '!stoppomo') && isBroadcaster) {
    resetStreamPomo();
    broadcastState();
    client.say(channel, `🛑 Stream Pomo reset.`);
  } else if (cmd === '!theme' && isBroadcaster && argText) {
    const requestedTheme = argText.toLowerCase();
    if (VALID_THEMES.includes(requestedTheme)) {
      currentTheme = requestedTheme;
      broadcastState();
      client.say(channel, `🎨 SuperSourBot theme switched to: ${currentTheme}`);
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

  if (streamPomo.running) {
    streamPomo.remainingSeconds--;
    if (streamPomo.remainingSeconds <= 0) {
      if (streamPomo.mode === 'work') {
        streamPomo.mode = 'break';
        streamPomo.remainingSeconds = streamPomo.breakDuration;
        streamPomo.totalSeconds = streamPomo.breakDuration;
        if (CHANNEL) {
          client.say(
            CHANNEL,
            `🔔 Pomo ${streamPomo.currentCycle} / ${streamPomo.totalCycles} Focus complete! Starting ${Math.round(streamPomo.breakDuration / 60)}m Break.`
          );
        }
      } else {
        streamPomo.currentCycle =
          streamPomo.currentCycle < streamPomo.totalCycles ? streamPomo.currentCycle + 1 : 1;
        streamPomo.mode = 'work';
        streamPomo.remainingSeconds = streamPomo.workDuration;
        streamPomo.totalSeconds = streamPomo.workDuration;
        if (CHANNEL) {
          client.say(
            CHANNEL,
            `🍅 Break is over! Starting Pomo ${streamPomo.currentCycle} / ${streamPomo.totalCycles} Focus.`
          );
        }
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
            `⏰ @${user}, your timer for "${currentTaskName}" finished! Type !done to complete it or !add_time <mins> to keep going.`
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
    https
      .get(`${process.env.PUBLIC_URL}/health`, (res) => {
        console.log(`Keep-alive ping: ${res.statusCode}`);
      })
      .on('error', (err) => console.error('Keep-alive error:', err.message));
  }, 10 * 60 * 1000);
}

const PORT = process.env.PORT || 10000;
server.listen(PORT, () => console.log(`SuperSourBot running on port ${PORT}`));