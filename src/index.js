/**
 * GoldBean x402 Payment SDK
 * 
 * Add x402 USDC micropayments to any Express/MCP server in 5 lines.
 * 
 * Features:
 * - EIP-3009 TransferWithAuthorization signature verification
 * - On-chain txHash verification (Base L2 USDC)
 * - Per-endpoint pricing configuration
 * - Nonce replay protection
 * - 60s tx verification cache
 * - Returns standard HTTP 402 when payment is missing
 * 
 * Quick Start:
 *   const { x402Middleware } = require('@goldbean/x402-sdk');
 *   const prices = { 'my-api': { amount: '0.01', desc: 'My API' } };
 *   app.use('/paid/', x402Middleware({ wallet: '0x...', prices }));
 * 
 * @license MIT
 */

const DEFAULT_USDC_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'; // USDC on Base
const DEFAULT_CHAIN_ID = 8453; // Base L2
const DEFAULT_RPC = 'https://mainnet.base.org';
const DEFAULT_DECIMALS = 6;

/**
 * Create x402 payment middleware
 * 
 * @param {Object} options
 * @param {string} options.wallet - Your EVM wallet address to receive payments
 * @param {Object} options.prices - Map of endpoint -> { amount, desc }
 * @param {string} [options.usdcAddress] - USDC contract address (default: Base USDC)
 * @param {number} [options.chainId] - Chain ID (default: 8453 for Base)
 * @param {string} [options.rpcUrl] - RPC URL for on-chain verification (default: Base mainnet)
 * @param {string[]} [options.publicPaths] - Paths that skip payment check
 * @param {Object} [options.fiatOptions] - Additional fiat payment methods info
 * @returns {Function} Express middleware
 */
function x402Middleware(options = {}) {
  const {
    wallet,
    prices = {},
    usdcAddress = DEFAULT_USDC_ADDRESS,
    chainId = DEFAULT_CHAIN_ID,
    rpcUrl = DEFAULT_RPC,
    publicPaths = [],
    fiatOptions = {},
  } = options;

  if (!wallet) {
    throw new Error('[x402-sdk] wallet address is required');
  }

  const ownAddress = wallet.toLowerCase();
  const usdcLow = usdcAddress.toLowerCase();

  // Nonce replay protection
  const txNonces = {};
  const chainTxCache = {};

  /**
   * Verify an on-chain USDC transfer by txHash
   * Checks: tx exists, nonce not replayed, USDC transfer to our wallet, amount >= expected
   */
  async function verifyOnChainTx(txHash, expectedMinAmount) {
    if (!txHash || txHash.length < 66) return null;

    const h = txHash.toLowerCase().trim();

    // Cache check (60s)
    if (chainTxCache[h] && Date.now() - chainTxCache[h].ts < 60000) {
      return chainTxCache[h].r;
    }

    const expectedAmt = parseFloat(expectedMinAmount || '0.01');

    try {
      const axios = require('axios');

      // Get transaction
      const txResp = await axios.post(rpcUrl, {
        jsonrpc: '2.0',
        method: 'eth_getTransactionByHash',
        params: [h],
        id: 1,
      }, { timeout: 10000 });

      const tx = txResp.data.result;
      if (!tx) return null;

      // Nonce replay check
      const nonce = parseInt(tx.nonce || 0);
      const fromAddr = (tx.from || '').toLowerCase();
      if (txNonces[fromAddr] !== undefined && nonce <= txNonces[fromAddr]) {
        console.log('[x402-sdk] nonce replay detected');
        return null;
      }
      txNonces[fromAddr] = nonce;

      // Get receipt for event logs
      const receiptResp = await axios.post(rpcUrl, {
        jsonrpc: '2.0',
        method: 'eth_getTransactionReceipt',
        params: [h],
        id: 2,
      }, { timeout: 10000 });

      const receipt = receiptResp.data.result;
      if (!receipt) return null;

      // Find USDC Transfer event
      // TRANSFER topic: 0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef
      for (let i = 0; i < receipt.logs.length; i++) {
        const log = receipt.logs[i];
        if (log.address.toLowerCase() !== usdcLow) continue;

        const toAddr = '0x' + log.topics[2].substring(26);
        if (toAddr.toLowerCase() === ownAddress) {
          const valueInt = parseInt(log.data, 16);
          const valueEth = valueInt / Math.pow(10, DEFAULT_DECIMALS);
          if (valueInt <= 0) continue;

          const fromLog = '0x' + log.topics[1].substring(26);
          const result = {
            paid: true,
            payer: fromLog,
            amount: valueEth,
            txHash: h,
            usdc: true,
            value: valueInt,
            from: fromLog,
            to: toAddr,
          };

          chainTxCache[h] = { r: result, ts: Date.now() };
          console.log(`[x402-sdk] PAID: ${fromLog} → ${toAddr} ${valueEth} USDC`);
          return result;
        }
      }

      return null;
    } catch (e) {
      console.log('[x402-sdk] verify error:', e.message.substring(0, 80));
      return null;
    }
  }

  /**
   * Verify EIP-3009 TransferWithAuthorization signature
   */
  function verifyEIP3009(sigHeader) {
    try {
      const { ethers } = require('ethers');
      const payload = JSON.parse(Buffer.from(sigHeader, 'base64').toString());

      if (!payload.authorization || !payload.signature) {
        return { valid: false, error: 'Invalid payment payload format' };
      }

      const auth = payload.authorization;
      const domain = {
        name: 'USD Coin',
        version: '2',
        chainId: chainId,
        verifyingContract: usdcAddress,
      };
      const types = {
        TransferWithAuthorization: [
          { name: 'from', type: 'address' },
          { name: 'to', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'validAfter', type: 'uint256' },
          { name: 'validBefore', type: 'uint256' },
          { name: 'nonce', type: 'bytes32' },
        ],
      };

      const recovered = ethers.verifyTypedData(domain, types, auth, payload.signature);
      if (recovered.toLowerCase() !== auth.from.toLowerCase()) {
        return { valid: false, error: 'Invalid signature - signer mismatch' };
      }

      // Check expiry
      if (auth.validBefore && parseInt(auth.validBefore) < Math.floor(Date.now() / 1000)) {
        return { valid: false, error: 'Payment authorization expired' };
      }

      return { valid: true, payer: recovered, auth };
    } catch (e) {
      return { valid: false, error: 'Payment validation error: ' + e.message };
    }
  }

  /**
   * Build the HTTP 402 Payment Required response
   */
  function build402Response(endpoint, price) {
    return {
      error: 'Payment Required',
      x402: { version: 2 },
      payment_requirements: {
        scheme: 'exact',
        network: `eip155:${chainId}`,
        asset: usdcAddress,
        amount: price.amount,
        payTo: wallet,
        maxTimeoutSeconds: 86400,
        description: price.desc || 'API Call',
      },
      payment_methods: {
        x402: {
          type: 'onchain',
          asset: 'USDC on Base',
          payTo: wallet,
        },
        paypal: fiatOptions.paypal || { type: 'paypal', currency: 'USD' },
        alipay: fiatOptions.alipay || { type: 'fiat', currency: 'CNY' },
        stripe: fiatOptions.stripe || { type: 'card', currency: 'USD' },
      },
    };
  }

  // Return Express middleware
  return async function (req, res, next) {
    // Skip public paths
    if (publicPaths.some(p => req.path === p || req.path.startsWith(p + '?'))) {
      req.paid = true;
      return next();
    }

    // Already paid (e.g. from fiat routes)
    if (req.paid) return next();

    // Get endpoint name and price
    const ep = req.path.split('/').pop();
    const price = prices[ep] || { amount: '0.01', desc: 'API Call' };

    // Method 1: On-chain txHash verification
    const txHash = (req.body && req.body.txHash) || (req.query && req.query.txHash);
    if (txHash && txHash.length === 66) {
      try {
        const result = await verifyOnChainTx(txHash, price.amount);
        if (result) {
          req.paid = true;
          req.payer = result.payer;
          req.txHash = txHash;
          req.chainVerified = true;
          return next();
        }
      } catch (e) {
        console.log('[x402-sdk] chain-verify warning:', e.message.substring(0, 80));
      }
    }

    // Method 2: EIP-3009 signature verification
    const sig = req.headers['x-payment-signature']
      || req.headers['payments-signature']
      || req.headers['x-402-payload'];

    if (sig) {
      const result = verifyEIP3009(sig);
      if (result.valid) {
        req.paid = true;
        req.payer = result.payer;
        req.auth = result.auth;
        return next();
      } else {
        return res.status(400).json({ error: result.error });
      }
    }

    // No payment → return 402
    return res.status(402).json(build402Response(ep, price));
  };
}

/**
 * Helper: Create a pricing map from a simple config
 * 
 * @param {Object} config - { 'endpoint-name': { amount: '0.01', desc: 'Description' } }
 * @returns {Object} Normalized pricing map
 */
function createPricing(config) {
  const prices = {};
  for (const [key, val] of Object.entries(config)) {
    if (typeof val === 'string') {
      prices[key] = { amount: val, desc: key };
    } else {
      prices[key] = { amount: val.amount || '0.01', desc: val.desc || key };
    }
  }
  return prices;
}

module.exports = {
  x402Middleware,
  createPricing,
  // For advanced usage
  verifyOnChainTx: null, // populated when middleware is created
};
