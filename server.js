require('dotenv').config();
const express = require('express');
const http = require('http');
const cors = require('cors');
const path = require('path');
const { Server } = require('socket.io');

const { ensureInit } = require('./db/firebase');
const { flushSave, saveStoreSync } = require('./db/cacheStore');
const authRoutes = require('./routes/auth');
const conversationRoutes = require('./routes/conversations');
const statusRoutes = require('./routes/status');
const postRoutes = require('./routes/posts');
const notificationRoutes = require('./routes/notifications');
const callRoutes = require('./routes/calls');
const adminRoutes = require('./routes/admin');
const storageRoutes = require('./routes/storage');
const profileRoutes = require('./routes/profile');
const discoverRoutes = require('./routes/discover');
const friendRoutes = require('./routes/friends');
const messageRequestRoutes = require('./routes/messageRequests');
const supportRoutes = require('./routes/support');
const folderRoutes = require('./routes/folders');
const reminderRoutes = require('./routes/reminders');
const aiRoutes = require('./routes/ai');
const appPackageRoutes = require('./routes/appPackage');
const { initSockets } = require('./sockets');

require('./config/secrets');

// Prevent unhandled errors from terminating Node.js process
process.on('uncaughtException', (err) => {
  console.error('Unhandled Exception intercepted:', err);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection intercepted at:', promise, 'reason:', reason);
});

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const corsOptions = {
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'X-Requested-With']
};
const io = new Server(server, {
  cors: { origin: true, credentials: true, methods: ['GET', 'POST'] },
  maxHttpBufferSize: 1e8 // 100MB for media files
});
app.set('io', io);

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith('sw.js') || filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  }
}));

let bootInitPromise = null;
function ensureBootInit() {
  if (!bootInitPromise) {
    bootInitPromise = ensureInit().catch((err) => {
      console.error('Failed to initialize SQLite database on boot:', err);
    });
  }
  return bootInitPromise;
}

app.use(async (req, res, next) => {
  await ensureBootInit();
  next();
});

// Firebase Storage route
app.use('/api/storage', storageRoutes);
app.use('/api/profile', profileRoutes);
app.use('/api/discover', discoverRoutes);
app.use('/api/friends', friendRoutes);
app.use('/api/message-requests', messageRequestRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/folders', folderRoutes);
app.use('/api/reminders', reminderRoutes);

// API routes
app.use('/api/auth', authRoutes);
app.use('/api/conversations', conversationRoutes);
app.use('/api/status', statusRoutes);
app.use('/api/posts', postRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/calls', callRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/app', appPackageRoutes);

const fs = require('fs');
const FIREBASE_CONFIG_PATH = path.join(__dirname, 'firebase-applet-config.json');

function loadPublicFirebaseConfig() {
  try {
    if (!fs.existsSync(FIREBASE_CONFIG_PATH)) return null;
    const raw = JSON.parse(fs.readFileSync(FIREBASE_CONFIG_PATH, 'utf8'));
    if (!raw || !raw.projectId || !raw.apiKey || !raw.firestoreDatabaseId) return null;
    return {
      projectId: raw.projectId,
      appId: raw.appId || '',
      apiKey: raw.apiKey,
      authDomain: raw.authDomain || '',
      firestoreDatabaseId: raw.firestoreDatabaseId,
      storageBucket: raw.storageBucket || '',
      messagingSenderId: raw.messagingSenderId || '',
      measurementId: raw.measurementId || '',
      oAuthClientId: raw.oAuthClientId || ''
    };
  } catch (err) {
    console.warn('Could not read firebase-applet-config.json:', err.message);
    return null;
  }
}

app.get('/api/firebase-config', (req, res) => {
  const cfg = loadPublicFirebaseConfig();
  if (!cfg) return res.status(503).json({ error: 'Firebase configuration unavailable' });
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json(cfg);
});

app.get('/api/health', (req, res) => {
  const cfg = loadPublicFirebaseConfig();
  res.json({
    ok: true,
    name: 'DARK CHAT',
    backend: cfg ? 'firebase-firestore' : 'sqlite-local',
    firebaseConfigured: Boolean(cfg),
    firebaseProjectId: cfg?.projectId || null,
    sqliteActive: true
  });
});

app.all('/api/*', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// SPA fallback
app.get('*', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initSockets(io);

const PORT = Number(process.env.PORT || 3000);

// On traditional servers / AI Studio / Railway / Docker, listen on PORT.
// On Vercel Serverless, export the Express app handler directly.
if (!process.env.VERCEL) {
  ensureBootInit()
    .then(() => {
      server.listen(PORT, '0.0.0.0', () => {
        console.log(`🚀 DARK CHAT running on http://0.0.0.0:${PORT} with embedded SQLite database`);
      });
    })
    .catch((err) => {
      console.error('Failed to initialize SQLite database on boot:', err);
      server.listen(PORT, '0.0.0.0', () => {
        console.log(`🚀 DARK CHAT running on http://0.0.0.0:${PORT} (fallback start)`);
      });
    });

  function gracefulShutdown(signal) {
    try {
      flushSave();
      saveStoreSync();
    } catch { /* ignore */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500);
  }

  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

module.exports = app;
