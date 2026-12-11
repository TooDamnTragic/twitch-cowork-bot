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
  res.status(200).send('OK - Super_Sour_Bot is awake!');
});

// ==========================================
// CONFIGURATION & LIMITS
// ==========================================
const MAX_TASK_LENGTH = 100;
const MAX_BACKLOG_ITEMS = 10;
const MAX_COLLAB_CHANNELS = 2;
const COMPLETED_FADE_MS = 10 * 60 * 1000; // 10 minutes
const IDLE_REMOVE_MS = 30 * 60 * 1000;    // 30 minutes
const VALID_THEMES = ['glass', 'cozy', 'cyberpunk', 'minimal', 'minimal2', 'retro', 'pixelcozy'];

const CHANNEL = (process.env.TWITCH_CHANNEL || '').trim().toLowerCase();

// Optional comma-separated collab channels from Render env var (e.g. "friend1,friend2")
const initialCollabChannels = (process.env.TWITCH_COLLAB_CHANNELS || '')
  .split(',')
  .map(c => c.replace(/^#/, '').trim().toLowerCase())
  .filter(c => c && c !== CHANNEL)
  .slice(0, MAX_COLLAB_CHANNELS);

// Maps collab channel name -> color slot (1 or 2)
const collabChannelSlots = {};

function assignRandomColorSlot(channelName) {
  const clean = channelName.replace(/^#/, '').trim().toLowerCase();
  if (collabChannelSlots[clean]) return collabChannelSlots[clean];

  const usedSlots = new Set(Object.values(collabChannelSlots));
  const available = [1, 2].filter(s => !usedSlots.has(s));
  if (available.length === 0) return null;

  const chosen = available[Math.floor(Math.random() * available.length)];
  collabChannelSlots[clean] = chosen;
  return chosen;
}

initialCollabChannels.forEach(assignRandomColorSlot);

// ==========================================
// STATE MANAGEMENT
// ==========================================
const users = {};

const streamPomo = {
  running: false,
  startedOnce: false,
  mode: 'work', // 'work' | 'break'
  remainingSeconds: 25 * 60,
  totalSeconds: 25 * 60,
  workDuration: 25 * 60,
  breakDuration: 5 * 60,
  currentCycle: 1,
  totalCycles: 4
};

const settings = {
  theme: 'glass', // Default: Super Sweet Frosted Glass
  timerHidden: false,
  soundEnabled: true,
  quietMode: false
};

function ensureUser(username, channelSlot = 0) {
  if (!users[username]) {
    users[username] = {
      active: null,
      completed: [],
      completedCount: 0,
      backlog: [],
      project: '',
      pomoRemaining: null,
      pomoPaused: false,
      channelSlot,
      lastActivity: Date.now()
    };
  } else {
    users[username].lastActivity = Date.now();
    users[username].channelSlot = channelSlot;
  }
  return users[username];
}

function findUserKey(targetName) {
  const clean = targetName.replace(/^@/, '').trim().toLowerCase();
  return Object.keys(users).find(k => k.toLowerCase() === clean) || null;
}

function sanitizeTasks(rawText) {
  return rawText
    .split(';')
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => (s.length > MAX_TASK_LENGTH ? s.slice(0, MAX_TASK_LENGTH - 1) + '…' : s));
}

function broadcastState() {
  io.emit('state_update', { users, streamPomo, settings });
}

function emitSound(type) {
  if (settings.soundEnabled) {
    io.emit('play_sound', type);
  }
}

// ==========================================
// TWITCH CHAT CONNECTION
// ==========================================
const channelsToJoin = [CHANNEL, ...Object.keys(collabChannelSlots)].filter(Boolean);

const client = new tmi.Client({
  options: { debug: false },
  identity: {
    username: (process.env.TWITCH_USERNAME || '').trim().toLowerCase(),
    password: (process.env.TWITCH_PASSWORD || '').trim()
  },
  channels: channelsToJoin
});

client.connect().catch(console.error);

client.on('connected', () => {
  console.log(`Connected to Twitch IRC! Joined channels: ${channelsToJoin.join(', ')}`);
});

// Always replies ONLY in your own primary channel so collab chats stay untouched
function sayPrimary(message, important = false) {
  if (!CHANNEL) return;
  if (!settings.quietMode || important) {
    client.say(CHANNEL, message);
  }
}

client.on('message', (channel, tags, message, self) => {
  if (self) return;

  const sourceChannel = channel.replace(/^#/, '').trim().toLowerCase();
  const isPrimaryChannel = sourceChannel === CHANNEL;
  const channelSlot = isPrimaryChannel ? 0 : collabChannelSlots[sourceChannel];

  // Ignore messages from any channel not actively tracked
  if (channelSlot === undefined) return;

  const username = tags['display-name'] || tags.username;
  const isBroadcaster =
    isPrimaryChannel &&
    (tags.badges?.broadcaster === '1' ||
      (tags.username && tags.username.toLowerCase() === CHANNEL));
  const isMod = isPrimaryChannel && (Boolean(tags.mod) || isBroadcaster);

  const msg = message.trim();
  if (!msg.startsWith('!')) return;

  let [rawCmd, ...args] = msg.split(/\s+/);
  let cmd = rawCmd.toLowerCase();
  let argText = args.join(' ').trim();

  // Support "!sour help" and "!sour pomo <mins> [task]"
  if (cmd === '!sour' && args.length > 0) {
    const sub = args[0].toLowerCase();
    if (sub === 'help') {
      cmd = '!help';
      args = args.slice(1);
      argText = args.join(' ').trim();
    } else if (sub === 'pomo') {
      cmd = '!pomo';
      args = args.slice(1);
      argText = args.join(' ').trim();
    }
  }

  // 1. HELP (!help | !sour help | !pomo help)
  if (
    cmd === '!help' ||
    cmd === '!taskhelp' ||
    (cmd === '!pomo' && argText.toLowerCase() === 'help')
  ) {
    io.emit('help_popup');
    sayPrimary(
      `@${username} 📋 Tasks: !task <text> | !now <text> | !later / !soon <text> | !backlog | !pick <#> | !edit <text> | !done | !skip | !remove [#] | !clear [done] || ⏳ Timers: !pomo <mins> [task] | !add_time <mins> | !pause | !play`,
      true
    );
    return;
  }

  // 2. ADD TASK (!task) — Active if free, else backlog
  if (cmd === '!task' && argText) {
    const user = ensureUser(username, channelSlot);
    const parts = sanitizeTasks(argText);
    if (parts.length === 0) return;

    const addedActive = !user.active;
    let firstActiveText = '';
    if (addedActive) {
      firstActiveText = parts.shift();
      user.active = { text: firstActiveText };
    }

    let queuedCount = 0;
    let hitLimit = false;
    for (const item of parts) {
      if (user.backlog.length < MAX_BACKLOG_ITEMS) {
        user.backlog.push(item);
        queuedCount++;
      } else {
        hitLimit = true;
      }
    }

    broadcastState();

    if (hitLimit) {
      sayPrimary(`⚠️ @${username}, backlog is capped at ${MAX_BACKLOG_ITEMS} tasks! Some items weren't added.`, true);
    } else if (addedActive && queuedCount > 0) {
      sayPrimary(`✨ @${username} started "${firstActiveText}" and queued ${queuedCount} task(s)!`);
    } else if (addedActive) {
      sayPrimary(`✨ @${username} added task: "${firstActiveText}"`);
    } else {
      sayPrimary(
        `📝 @${username} queued ${queuedCount === 1 ? `"${parts[0]}"` : `${queuedCount} tasks`} in backlog! (${user.backlog.length} waiting)`
      );
    }
  }

  // 3. SET IMMEDIATE ACTIVE TASK (!now)
  else if (cmd === '!now' && argText) {
    const user = ensureUser(username, channelSlot);
    const parts = sanitizeTasks(argText);
    if (parts.length === 0) return;

    if (user.active) {
      if (user.backlog.length < MAX_BACKLOG_ITEMS) {
        user.backlog.unshift(user.active.text);
      } else {
        sayPrimary(`⚠️ @${username}, your backlog is full (${MAX_BACKLOG_ITEMS} max). Remove or finish a task first.`, true);
        return;
      }
    }

    user.active = { text: parts[0] };
    for (const item of parts.slice(1)) {
      if (user.backlog.length < MAX_BACKLOG_ITEMS) user.backlog.push(item);
    }

    broadcastState();
    sayPrimary(`⚡ @${username} switched active task to: "${user.active.text}"`);
  }

  // 4. QUEUE TASKS (!later / !soon)
  else if ((cmd === '!later' || cmd === '!soon') && argText) {
    const user = ensureUser(username, channelSlot);
    const parts = sanitizeTasks(argText);
    if (parts.length === 0) return;

    const availableSlots = MAX_BACKLOG_ITEMS - user.backlog.length;
    if (availableSlots <= 0) {
      sayPrimary(`⚠️ @${username}, your backlog is full (${MAX_BACKLOG_ITEMS} max)! Finish or !remove a task first.`, true);
      return;
    }

    const toAdd = parts.slice(0, availableSlots);
    const hitLimit = parts.length > availableSlots;

    if (cmd === '!later') user.backlog.push(...toAdd);
    else user.backlog.unshift(...toAdd);

    if (!user.active && user.backlog.length > 0) {
      user.active = { text: user.backlog.shift() };
    }

    broadcastState();
    if (hitLimit) {
      sayPrimary(`⚠️ @${username} added ${toAdd.length} task(s), reaching the ${MAX_BACKLOG_ITEMS}-task backlog cap.`, true);
    } else {
      sayPrimary(`📝 @${username} queued ${toAdd.length} task(s)! (${user.backlog.length} in backlog)`);
    }
  }

  // 5. EDIT / RENAME (!edit / !rename)
  else if ((cmd === '!edit' || cmd === '!rename') && argText) {
    const user = users[username];
    if (user && user.active) {
      user.lastActivity = Date.now();
      user.channelSlot = channelSlot;
      const updated = argText.length > MAX_TASK_LENGTH
        ? argText.slice(0, MAX_TASK_LENGTH - 1) + '…'
        : argText;
      user.active.text = updated;
      broadcastState();
      sayPrimary(`✏️ @${username} updated active task to: "${updated}"`);
    } else {
      sayPrimary(`@${username}, you don't have an active task to edit! Use !task <text> first.`, true);
    }
  }

  // 6. VIEW BACKLOG & 5-SECOND HIGHLIGHT (!backlog / !queue)
  else if (cmd === '!backlog' || cmd === '!queue') {
    const user = users[username];
    if (!user || (!user.active && user.backlog.length === 0)) {
      sayPrimary(`@${username}, your task list is empty! Use !task <text> to add one.`, true);
    } else {
      user.lastActivity = Date.now();
      io.emit('highlight_user', username);
      const currentStr = user.active ? `Active: "${user.active.text}"` : 'Active: None';
      const queueStr = user.backlog.length > 0
        ? 'Backlog: ' + user.backlog.map((t, i) => `${i + 1}. ${t}`).join(' | ')
        : 'Backlog: Empty';
      sayPrimary(`📋 @${username} — ${currentStr} || ${queueStr}`, true);
    }
  }

  // 7. PICK TASK BY NUMBER (!pick <#> / !settask <#>)
  else if ((cmd === '!pick' || cmd === '!settask') && argText) {
    const user = users[username];
    const index = parseInt(argText, 10) - 1;
    if (!user || isNaN(index) || index < 0 || index >= user.backlog.length) {
      sayPrimary(`@${username}, invalid backlog number! Type !backlog to see your numbered tasks.`, true);
    } else {
      user.lastActivity = Date.now();
      user.channelSlot = channelSlot;
      const chosenTask = user.backlog.splice(index, 1)[0];
      if (user.active) user.backlog.unshift(user.active.text);
      user.active = { text: chosenTask };
      broadcastState();
      sayPrimary(`🎯 @${username} switched active task to: "${chosenTask}"!`);
    }
  }

  // 8. COMPLETE TASK (!done) — Clears personal timer
  else if (cmd === '!done') {
    const user = users[username];
    if (!user || !user.active) {
      sayPrimary(`@${username}, you don't have an active task right now!`, true);
      return;
    }

    user.lastActivity = Date.now();
    user.channelSlot = channelSlot;
    const finishedText = user.active.text;
    user.completed.push({ text: finishedText, completedAt: Date.now() });
    if (user.completed.length > 3) user.completed.shift();
    user.completedCount++;

    user.pomoRemaining = null;
    user.pomoPaused = false;

    if (user.backlog.length > 0) {
      const nextTask = user.backlog.shift();
      user.active = { text: nextTask };
      sayPrimary(`🎉 @${username} completed "${finishedText}"! Now working on: "${nextTask}"`);
    } else {
      user.active = null;
      sayPrimary(`🎉 @${username} completed "${finishedText}"! Backlog is empty.`);
    }

    emitSound('done');
    broadcastState();
  }

  // 9. SKIP TASK (!skip / !next) — Moves active to end of backlog & clears timer
  else if (cmd === '!skip' || cmd === '!next') {
    const user = users[username];
    if (!user || !user.active) {
      sayPrimary(`@${username}, you don't have an active task to skip!`, true);
      return;
    }

    user.lastActivity = Date.now();
    user.channelSlot = channelSlot;
    if (user.backlog.length > 0) {
      const skippedText = user.active.text;
      const nextTask = user.backlog.shift();
      user.backlog.push(skippedText);
      user.active = { text: nextTask };
      user.pomoRemaining = null;
      user.pomoPaused = false;
      broadcastState();
      sayPrimary(`⏭️ @${username} moved "${skippedText}" to backlog. Now working on: "${nextTask}"`);
    } else {
      sayPrimary(
        `@${username}, your backlog is empty so there's nothing else to skip to! Use !remove to delete "${user.active.text}".`,
        true
      );
    }
  }

  // 10. REMOVE (!remove [#])
  else if (cmd === '!remove') {
    const user = users[username];
    if (!user) return;
    user.lastActivity = Date.now();

    if (!argText) {
      if (user.active) {
        const removed = user.active.text;
        user.pomoRemaining = null;
        user.pomoPaused = false;
        user.active = user.backlog.length > 0 ? { text: user.backlog.shift() } : null;
        broadcastState();
        sayPrimary(
          user.active
            ? `🗑️ @${username} removed "${removed}". Next up: "${user.active.text}"`
            : `🗑️ @${username} removed active task "${removed}".`
        );
      } else {
        sayPrimary(`@${username}, you have no active task to remove.`, true);
      }
    } else {
      const index = parseInt(argText, 10) - 1;
      if (isNaN(index) || index < 0 || index >= user.backlog.length) {
        sayPrimary(`@${username}, invalid backlog number! Use !backlog to check your list.`, true);
      } else {
        const removed = user.backlog.splice(index, 1)[0];
        broadcastState();
        sayPrimary(`🗑️ @${username} removed #${index + 1} ("${removed}") from their backlog.`);
      }
    }
  }

  // 11. CLEAR (!clear / !clear done)
  else if (cmd === '!clear') {
    const user = users[username];
    if (!user) return;

    if (argText.toLowerCase() === 'done') {
      user.lastActivity = Date.now();
      user.completed = [];
      broadcastState();
      sayPrimary(`🧹 @${username} cleared their completed tasks.`);
    } else {
      delete users[username];
      broadcastState();
      sayPrimary(`🧹 @${username} cleared all tasks, backlog, and timers.`);
    }
  }

  // 12. PROJECT TAG (!project [name])
  else if (cmd === '!project') {
    const user = ensureUser(username, channelSlot);
    user.project = argText.slice(0, 24);
    broadcastState();
    sayPrimary(
      user.project ? `@${username} set project tag to [${user.project}]` : `@${username} cleared project tag.`
    );
  }

  // 13. PERSONAL TIMER (!pomo / !sour pomo / !add_time / !pause / !play)
  else if (cmd === '!pomo' && argText) {
    const [minStr, ...taskWords] = argText.split(/\s+/);
    const minutes = parseInt(minStr, 10);
    if (!isNaN(minutes) && minutes > 0 && minutes <= 240) {
      const user = ensureUser(username, channelSlot);
      user.pomoRemaining = minutes * 60;
      user.pomoPaused = false;

      const customTask = taskWords.join(' ').trim();
      if (customTask) {
        const clean = customTask.length > MAX_TASK_LENGTH
          ? customTask.slice(0, MAX_TASK_LENGTH - 1) + '…'
          : customTask;
        user.active = { text: clean };
      } else if (!user.active) {
        user.active = { text: 'Focus Session' };
      }

      broadcastState();
      sayPrimary(`⏳ @${username} started a ${minutes}m timer for "${user.active.text}"!`);
    } else {
      sayPrimary(`@${username}, use "!pomo <1-240> [task]" or "!help" for commands.`, true);
    }
  }

  else if (cmd === '!add_time' && argText) {
    const minutes = parseInt(argText.split(/\s+/)[0], 10);
    if (!isNaN(minutes) && minutes > 0 && minutes <= 240) {
      const user = ensureUser(username, channelSlot);
      if (!user.active) user.active = { text: 'Focus Session' };
      user.pomoRemaining = (user.pomoRemaining || 0) + minutes * 60;
      user.pomoPaused = false;
      broadcastState();
      sayPrimary(
        `⏳ @${username} added ${minutes}m to "${user.active.text}" (${Math.ceil(user.pomoRemaining / 60)}m left).`
      );
    } else {
      sayPrimary(`@${username}, specify valid minutes (e.g., !add_time 15).`, true);
    }
  }

  else if (cmd === '!pause') {
    const user = users[username];
    if (user && user.pomoRemaining && !user.pomoPaused) {
      user.lastActivity = Date.now();
      user.pomoPaused = true;
      broadcastState();
      sayPrimary(`⏸️ @${username} paused their personal timer.`);
    }
  }

  else if (cmd === '!play' || cmd === '!resume' || cmd === '!unpause') {
    const user = users[username];
    if (user && user.pomoRemaining && user.pomoPaused) {
      user.lastActivity = Date.now();
      user.pomoPaused = false;
      broadcastState();
      sayPrimary(`▶️ @${username} resumed their personal timer.`);
    }
  }

  // 14. MODERATION (!modclear @username — primary channel mods/broadcaster only)
  else if (cmd === '!modclear' && isMod && argText) {
    const targetKey = findUserKey(argText.split(/\s+/)[0]);
    if (targetKey) {
      delete users[targetKey];
      broadcastState();
      sayPrimary(`🛡️ Cleared ${targetKey}'s tasks from the board.`, true);
    } else {
      sayPrimary(`@${username}, no active board entry found for "${argText}".`, true);
    }
  }

  // 15. BROADCASTER-ONLY CONTROLS (Primary channel broadcaster only)
  else if (cmd === '!startpomo' && isBroadcaster) {
    const [wMin, bMin, cycles] = args.map(n => parseInt(n, 10));
    if (!isNaN(wMin) && wMin > 0) streamPomo.workDuration = wMin * 60;
    if (!isNaN(bMin) && bMin > 0) streamPomo.breakDuration = bMin * 60;
    if (!isNaN(cycles) && cycles > 0) streamPomo.totalCycles = cycles;
    streamPomo.currentCycle = 1;
    streamPomo.mode = 'work';
    streamPomo.totalSeconds = streamPomo.workDuration;
    streamPomo.remainingSeconds = streamPomo.workDuration;
    streamPomo.running = true;
    streamPomo.startedOnce = true;
    broadcastState();
    sayPrimary(
      `🍅 Stream Focus started (${Math.round(streamPomo.workDuration / 60)}m work / ${Math.round(streamPomo.breakDuration / 60)}m break • ${streamPomo.totalCycles} cycles).`,
      true
    );
  }

  else if (cmd === '!pausepomo' && isBroadcaster) {
    streamPomo.running = !streamPomo.running;
    if (streamPomo.running) streamPomo.startedOnce = true;
    broadcastState();
    sayPrimary(streamPomo.running ? `▶️ Stream Focus resumed!` : `⏸️ Stream Focus paused.`, true);
  }

  else if (cmd === '!theme' && isBroadcaster) {
    let requested = argText.toLowerCase().replace(/\s+/g, '');
    if (requested === 'pixel') requested = 'pixelcozy';

    if (VALID_THEMES.includes(requested)) {
      settings.theme = requested;
      broadcastState();
      sayPrimary(`🎨 Overlay theme switched to: ${requested}`, true);
    } else {
      sayPrimary(`Available themes: ${VALID_THEMES.join(', ')}`, true);
    }
  }

  else if ((cmd === '!hidetimer' || cmd === '!showtimer' || cmd === '!gaming') && isBroadcaster) {
    if (cmd === '!hidetimer') settings.timerHidden = true;
    else if (cmd === '!showtimer') settings.timerHidden = false;
    else settings.timerHidden = !settings.timerHidden;
    broadcastState();
    sayPrimary(
      settings.timerHidden
        ? `🎮 Gaming mode ON — Main timer hidden & background transparent.`
        : `🍅 Co-working mode ON — Main timer visible.`,
      true
    );
  }

  else if (cmd === '!sound' && isBroadcaster) {
    settings.soundEnabled = !settings.soundEnabled;
    broadcastState();
    sayPrimary(settings.soundEnabled ? `🔔 Overlay sound chimes ON.` : `🔇 Overlay sound chimes OFF.`, true);
  }

  else if (cmd === '!quietmode' && isBroadcaster) {
    settings.quietMode = !settings.quietMode;
    broadcastState();
    sayPrimary(
      settings.quietMode
        ? `🤫 Quiet mode ON (chat replies limited to !help, !backlog, warnings, and timer alerts).`
        : `💬 Quiet mode OFF (full chat confirmations enabled).`,
      true
    );
  }

  else if (cmd === '!clearall' && isBroadcaster) {
    for (const key of Object.keys(users)) {
      delete users[key];
    }
    broadcastState();
    sayPrimary(`🧹 Entire task board cleared for a fresh session!`, true);
  }

  // 16. LIVE COLLAB CHANNEL MANAGEMENT (!addchannel / !removechannel / !clearchannels)
  else if (cmd === '!addchannel' && isBroadcaster && argText) {
    const target = argText.split(/\s+/)[0].replace(/^[@#]/, '').toLowerCase();
    if (!target || target === CHANNEL) {
      sayPrimary(`⚠️ Please enter a valid collaborating streamer's username.`, true);
      return;
    }
    if (collabChannelSlots[target]) {
      sayPrimary(`ℹ️ Already listening to ${target}'s chat (Color Slot ${collabChannelSlots[target]}).`, true);
      return;
    }
    const slot = assignRandomColorSlot(target);
    if (!slot) {
      sayPrimary(`⚠️ Maximum of ${MAX_COLLAB_CHANNELS} collab channels reached! Use !removechannel <name> first.`, true);
      return;
    }
    client.join(target).catch(err => console.error(`Failed to join ${target}:`, err));
    sayPrimary(`🤝 Now reading tasks from ${target}'s chat (Color Slot ${slot})!`, true);
  }

  else if (cmd === '!removechannel' && isBroadcaster && argText) {
    const target = argText.split(/\s+/)[0].replace(/^[@#]/, '').toLowerCase();
    if (collabChannelSlots[target]) {
      delete collabChannelSlots[target];
      client.part(target).catch(() => { });
      sayPrimary(`👋 Stopped reading ${target}'s chat.`, true);
    } else {
      sayPrimary(`ℹ️ Not currently listening to "${target}".`, true);
    }
  }

  else if (cmd === '!clearchannels' && isBroadcaster) {
    const activeCollabs = Object.keys(collabChannelSlots);
    for (const ch of activeCollabs) {
      delete collabChannelSlots[ch];
      client.part(ch).catch(() => { });
    }
    sayPrimary(`🧹 Disconnected from all collaborating streamer chats.`, true);
  }
});

// ==========================================
// MASTER 1-SECOND LOOP
// ==========================================
setInterval(() => {
  const now = Date.now();
  let stateChanged = false;

  // 1. Stream-wide Pomodoro with Cycle Progression
  if (streamPomo.running) {
    streamPomo.remainingSeconds--;
    if (streamPomo.remainingSeconds <= 0) {
      if (streamPomo.mode === 'work') {
        streamPomo.mode = 'break';
        streamPomo.totalSeconds = streamPomo.breakDuration;
        streamPomo.remainingSeconds = streamPomo.breakDuration;
        sayPrimary(`🔔 Pomo ${streamPomo.currentCycle}/${streamPomo.totalCycles} complete! Take a ${Math.round(streamPomo.breakDuration / 60)}-minute break.`, true);
      } else {
        streamPomo.mode = 'work';
        streamPomo.currentCycle = streamPomo.currentCycle >= streamPomo.totalCycles
          ? 1
          : streamPomo.currentCycle + 1;
        streamPomo.totalSeconds = streamPomo.workDuration;
        streamPomo.remainingSeconds = streamPomo.workDuration;
        sayPrimary(`🍅 Break over! Starting Pomo ${streamPomo.currentCycle}/${streamPomo.totalCycles} (${Math.round(streamPomo.workDuration / 60)}m).`, true);
      }
      emitSound('stream_switch');
      stateChanged = true;
    }
  }

  // 2. Personal Timers, 10m Completed Fade, & 30m Idle Removal
  for (const [user, data] of Object.entries(users)) {
    if (data.pomoRemaining !== null && !data.pomoPaused) {
      data.pomoRemaining--;
      if (data.pomoRemaining <= 0) {
        data.pomoRemaining = null;
        data.pomoPaused = false;
        data.lastActivity = now;
        stateChanged = true;
        emitSound('user_timer');
        const taskName = data.active ? data.active.text : 'Focus Session';
        sayPrimary(
          `⏰ @${user}, your timer for "${taskName}" has ended! Type !add_time <mins> to keep working, !done to finish & start your next task, or !skip to move it to your backlog.`,
          true
        );
      }
    }

    if (data.completed.length > 0) {
      const before = data.completed.length;
      data.completed = data.completed.filter(c => now - c.completedAt < COMPLETED_FADE_MS);
      if (data.completed.length !== before) stateChanged = true;
    }

    const isFinished = !data.active && data.backlog.length === 0 && data.pomoRemaining === null;
    if (isFinished && now - data.lastActivity >= IDLE_REMOVE_MS) {
      delete users[user];
      stateChanged = true;
    }
  }

  const userTimers = {};
  for (const [user, data] of Object.entries(users)) {
    userTimers[user.toLowerCase()] = {
      remaining: data.pomoRemaining,
      paused: data.pomoPaused
    };
  }
  io.emit('pomo_tick', { streamPomo, userTimers });

  if (stateChanged) broadcastState();
}, 1000);

io.on('connection', (socket) => {
  socket.emit('state_update', { users, streamPomo, settings });
});

if (process.env.PUBLIC_URL) {
  setInterval(() => {
    https.get(`${process.env.PUBLIC_URL}/health`, (res) => {
      console.log(`Keep-alive ping: ${res.statusCode}`);
    }).on('error', (err) => console.error('Keep-alive error:', err.message));
  }, 10 * 60 * 1000);
}

const PORT = process.env.PORT || 10000;
server.listen(PORT, () => console.log(`Super_Sour_Bot running on port ${PORT}`));