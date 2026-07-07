const express = require('express');
const { x402Middleware, createPricing } = require('../src');

const app = express();
app.use(express.json());

const WALLET = '0x7484b0bca25d2ee56e9b0535572d4cf44a047d98';

const prices = createPricing({
  'llm-chat':    { amount: '0.03', desc: 'AI Chat' },
  'image-gen':   { amount: '0.03', desc: 'Image Generation' },
  'web-search':  { amount: '0.01', desc: 'Web Search' },
  'ocr':         { amount: '0.01', desc: 'OCR' },
});

app.use('/paid/', x402Middleware({
  wallet: WALLET,
  prices: prices,
  publicPaths: ['/paid/plans', '/paid/status'],
}));

app.get('/paid/plans', (req, res) => {
  res.json({
    plans: [
      { name: 'Free', price: 0, calls: 100 },
      { name: 'Pro', price: 9.99, calls: 'unlimited' },
    ],
    paymentMethods: ['x402 USDC on Base', 'PayPal', 'Alipay']
  });
});

app.get('/paid/status', (req, res) => {
  res.json({ status: 'ok', version: '1.0.0', network: 'Base L2' });
});

app.get('/paid/llm-chat', (req, res) => {
  // Payment is verified here — req.paid === true
  const q = req.query.q || 'Hello';
  res.json({
    paid: req.paid,
    payer: req.payer,
    query: q,
    response: `AI response to: ${q}`,
    timestamp: new Date().toISOString(),
  });
});

const PORT = 3000;
app.listen(PORT, () => {
  console.log(`x402 SDK example running on http://localhost:${PORT}`);
  console.log(`Wallet: ${WALLET}`);
  console.log(`Try: curl http://localhost:${PORT}/paid/llm-chat?q=hello`);
  console.log(`You'll get a 402 Payment Required response`);
});
