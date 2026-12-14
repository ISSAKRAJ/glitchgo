import { loadServerEnv } from './lib/env.js';

loadServerEnv();

import express from 'express';
import cors from 'cors';
import { apiRouter } from './routes/api.js';
import { adminzeroRouter } from './routes/adminzero.js';

const app = express();
const PORT = process.env.PORT || 5000;

// Respect single proxy hop (Render / Vercel) for accurate req.ip rate limiting
app.set('trust proxy', 1);

// Configure allowed origins (supports comma-separated list of URLs)
const defaultOrigins = [
  'http://localhost:3000',
  'http://localhost:3001',
  'https://glitchgo.tech',
  'https://www.glitchgo.tech'
];
const allowedOrigins = process.env.FRONTEND_URL
  ? [...process.env.FRONTEND_URL.split(',').map(url => url.trim()), ...defaultOrigins]
  : defaultOrigins;

// Enable CORS so multiple frontend domains can communicate with the backend
app.use(cors({
  origin: allowedOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  exposedHeaders: [
    'X-RateLimit-Remaining',
    'X-RateLimit-Reset',
    'X-AdminZero-Credits-Remaining',
    'X-AdminZero-PII-Scrubbed'
  ]
}));

// Body parser with explicit payload limit (supports base64 UPI receipt uploads)
app.use(express.json({ limit: '5mb' }));

// Server health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// Register AdminZero semantic gateway API routes
app.use('/api', apiRouter);
app.use('/api/adminzero', adminzeroRouter);

app.listen(PORT, () => {
  console.log(`=========================================`);
  console.log(`  AdminZero Semantic Gateway Running     `);
  console.log(`  Port: ${PORT}                          `);
  console.log(`  Environment: ${process.env.NODE_ENV || 'development'} `);
  console.log(`=========================================`);
});
