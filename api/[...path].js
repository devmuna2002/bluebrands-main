'use strict';
/* Vercel serverless entry: every /api/* request is handled by the one
   canonical backend (server.js). Static files (index.html, assets, ...)
   are served by Vercel directly from the repo root (see vercel.json).
   The JSON database lives in /tmp on Vercel (writable, per-instance);
   set BLUBRANDS_DATA_DIR in the dashboard to override. */
if (!process.env.BLUBRANDS_DATA_DIR) process.env.BLUBRANDS_DATA_DIR = '/tmp/blubrands-data';
module.exports = require('../server.js');
