// Import only what we use to keep the module clean and avoid unused warnings
import { mkdir, open } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import vm from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';
import https from 'node:https';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readdir, stat as fsStat, rm, rename as fsRename, mkdir as fsMkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';

// Surface any unexpected async errors instead of silent exits
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
  process.exit(1);
});

// We now derive mediaId dynamically from the vault page (from `allMedia`).
// Accept inputs: drivePath and vaultId only.
const [, , drivePath, vaultId, gameId] = process.argv;

if (!drivePath || !vaultId || !gameId) {
  console.error('Usage: node index.js <drivePath> <vaultId> <gameId>');
  process.exit(1);
}

// Sanitize file name and embed the media id for traceability
const safeFileName = (name, id) =>
  name.replace("The Vault:", '').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim().slice(0, 255) + " " + `[${id}]` ;

// Format bytes to human-readable format (GB, MB, KB, bytes)
const formatBytes = (bytes) => {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
};

// Get disk space statistics for a given path
const getDiskSpace = async (path) => {
  try {
    // Try using statfs (available in Node.js 18.5.0+)
    // Dynamically import to handle cases where it might not be available
    const { statfs } = await import('node:fs/promises');
    const stats = await statfs(path);
    const total = BigInt(stats.blocks) * BigInt(stats.bsize);
    const free = BigInt(stats.bavail) * BigInt(stats.bsize);
    const used = total - free;
    return {
      total: Number(total),
      free: Number(free),
      used: Number(used),
    };
  } catch (err) {
    // Fallback: use df command (Unix-like systems)
    try {
      const { execSync } = await import('node:child_process');
      const output = execSync(`df -k "${path}"`, { encoding: 'utf8' });
      const lines = output.trim().split('\n');
      if (lines.length > 1) {
        const parts = lines[1].split(/\s+/);
        const totalKB = parseInt(parts[1], 10) * 1024;
        const usedKB = parseInt(parts[2], 10) * 1024;
        const freeKB = parseInt(parts[3], 10) * 1024;
        return {
          total: totalKB,
          used: usedKB,
          free: freeKB,
        };
      }
    } catch (dfErr) {
      // If both methods fail, return null
      return null;
    }
    return null;
  }
};

// Render a progress bar
const renderProgressBar = (current, total, width = 40) => {
  if (total === 0) return '[>'.padEnd(width + 1, ' ') + ']';
  const percentage = Math.min(100, (current / total) * 100);
  const filled = Math.floor((percentage / 100) * width);
  const empty = width - filled;
  const bar = '='.repeat(filled) + '>'.repeat(filled < width ? 1 : 0) + ' '.repeat(empty);
  return `[${bar}] ${percentage.toFixed(1)}%`;
};

// Provide a browser-like header set to avoid basic bot blocks on some sites
const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Upgrade-Insecure-Requests': '1',
  'Connection': 'keep-alive',
};

// Helper to merge headers with defaults
const mergeHeaders = (extra = {}) => ({ ...DEFAULT_HEADERS, ...extra });

// Retry wrapper with exponential backoff for transient network/TLS/DNS failures
const withRetries = async (operation, attempts = 3, initialDelayMs = 800) => {
  let lastError;
  let delay = initialDelayMs;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (i === attempts) break;
      await sleep(delay);
      delay *= 2;
    }
  }
  throw lastError;
};

// Fetch wrapper that injects browser-like headers and retries on failure
const fetchWithBrowserHeaders = async (url, init = {}) => {
  return withRetries(async () => {
    const res = await fetch(url, {
      redirect: 'follow',
      ...init,
      headers: mergeHeaders(init.headers || {}),
    });
    return res;
  });
};

// Low-level HTTPS/HTTP GET helper with redirects and headers (fallback when fetch fails)
const httpGetText = (url, headers = {}, maxRedirects = 3, insecure = false) => new Promise((resolve, reject) => {
  const doRequest = (currentUrl, redirectsRemaining) => {
    try {
      const urlObj = new URL(currentUrl);
      const lib = urlObj.protocol === 'http:' ? http : https;
      const agent = urlObj.protocol === 'http:'
        ? new http.Agent({ keepAlive: false })
        : new https.Agent({
            keepAlive: false,
            rejectUnauthorized: !insecure,
            servername: urlObj.hostname,
            checkServerIdentity: insecure ? () => undefined : undefined,
          });
      const req = lib.request({
        method: 'GET',
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (urlObj.protocol === 'http:' ? 80 : 443),
        path: urlObj.pathname + urlObj.search,
        headers: mergeHeaders(headers),
        agent,
      }, (res) => {
        const { statusCode, headers: resHeaders } = res;
        if (statusCode && statusCode >= 300 && statusCode < 400 && resHeaders.location && redirectsRemaining > 0) {
          const nextUrl = new URL(resHeaders.location, currentUrl).toString();
          res.resume();
          agent.destroy();
          return doRequest(nextUrl, redirectsRemaining - 1);
        }
        if (!statusCode || statusCode < 200 || statusCode >= 300) {
          res.resume();
          agent.destroy();
          return reject(new Error(`HTTP GET failed for ${currentUrl} (status ${statusCode})`));
        }
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          agent.destroy();
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
        res.on('close', () => agent.destroy());
      });
      req.on('error', (e) => { agent.destroy(); reject(e); });
      req.end();
    } catch (err) {
      reject(err);
    }
  };
  doRequest(url, maxRedirects);
});

// Fetch the vault page HTML for a given vault id (with fetch first, then HTTPS fallback)
const fetchVaultPageHtml = async (vaultId) => {
  const url = `https://vimm.net/vault/${vaultId}`;
  try {
    const res = await fetchWithBrowserHeaders(url);
    if (!res.ok) throw new Error(`Bad response ${res.status}`);
    return await res.text();
  } catch (err) {
    try {
      // First try secure https
      return await httpGetText(url, {}, 3, false);
    } catch (secureErr) {
      try {
        // Then try with insecure TLS allowance
        return await httpGetText(url, {}, 3, true);
      } catch (insecureErr) {
        const message = (err && err.message) || String(err);
        const secureMessage = (secureErr && secureErr.message) || String(secureErr);
        const insecureMessage = (insecureErr && insecureErr.message) || String(insecureErr);
        throw new Error(`Failed to fetch vault page ${url}: primary=${message}; secureFallback=${secureMessage}; insecureFallback=${insecureMessage}`);
      }
    }
  }
};

const getGameTitleFromHtml = (html, fallbackName) => {
  const titleMatch = /<title>(.*?)<\/title>/i.exec(html);
  const rawTitle = titleMatch ? titleMatch[1] : null;
  const title = rawTitle ? rawTitle.split(' - ')[0].trim() : undefined;
  return title || fallbackName || 'game';
};

// Helper function to extract array with balanced brackets
// This handles nested arrays/objects better than simple regex
const extractBalancedArray = (html, varName) => {
  // Look for the pattern: const/var/let varName = [
  const startPattern = new RegExp(`(?:var|let|const)\\s+${varName}\\s*=\\s*\\[`, 'i');
  const startMatch = startPattern.exec(html);
  if (!startMatch) return null;
  
  const startIndex = startMatch.index + startMatch[0].length - 1; // Position of '['
  let depth = 1;
  let i = startIndex + 1;
  let inString = false;
  let stringChar = null;
  let escaped = false;
  
  while (i < html.length && depth > 0) {
    const char = html[i];
    
    if (escaped) {
      escaped = false;
      i++;
      continue;
    }
    
    if (char === '\\' && inString) {
      escaped = true;
      i++;
      continue;
    }
    
    if ((char === '"' || char === "'") && !inString) {
      inString = true;
      stringChar = char;
    } else if (char === stringChar && inString) {
      inString = false;
      stringChar = null;
    } else if (!inString) {
      if (char === '[') depth++;
      else if (char === ']') depth--;
    }
    
    i++;
  }
  
  if (depth === 0) {
    // Found matching bracket
    const arrayContent = html.substring(startIndex, i);
    return arrayContent;
  }
  
  return null;
};

// Extract the JavaScript array literal assigned to `allMedia` or `media` from page HTML.
// Handle a few common shapes the site might use to assign this data.
const extractAllMediaArrayLiteral = (html) => {
  // First, try the balanced bracket approach for "media" (most common on the site)
  const balancedMedia = extractBalancedArray(html, 'media');
  if (balancedMedia) {
    return balancedMedia;
  }
  
  // Then try for "allMedia"
  const balancedAllMedia = extractBalancedArray(html, 'allMedia');
  if (balancedAllMedia) {
    return balancedAllMedia;
  }
  
  // Fallback to regex patterns (less reliable for nested structures)
  const patterns = [
    // Var/let/const declarations for media (PRIORITY - most common format on the site)
    /(?:var|let|const)\s+media\s*=\s*(\[[\s\S]*?\]);/,
    // Direct assignment: media = [...]; (no var/let/const)
    /\bmedia\s*=\s*(\[[\s\S]*?\]);/,
    // Var/let/const declarations for allMedia
    /(?:var|let|const)\s+allMedia\s*=\s*(\[[\s\S]*?\]);/,
    // Direct assignment: allMedia = [...];
    /\ballMedia\s*=\s*(\[[\s\S]*?\]);/,
    // Object with versions property (unquoted)
    /\ballMedia\s*=\s*\{\s*versions\s*:\s*(\[[\s\S]*?\])\s*\}/,
    // Object with versions property (quoted)
    /\ballMedia\s*=\s*\{\s*"versions"\s*:\s*(\[[\s\S]*?\])\s*\}/,
    // Object with versions property (single quotes)
    /\ballMedia\s*=\s*\{\s*'versions'\s*:\s*(\[[\s\S]*?\])\s*\}/,
    // Var/let/const with object
    /(?:var|let|const)\s+allMedia\s*=\s*\{\s*versions\s*:\s*(\[[\s\S]*?\])\s*\};/,
    // Window.allMedia or similar
    /(?:window\.|this\.)?allMedia\s*=\s*(\[[\s\S]*?\]);/,
    // Window.media or similar
    /(?:window\.|this\.)?media\s*=\s*(\[[\s\S]*?\]);/,
    // Try to find array-like structure near "media" keyword (more flexible) - check media first
    /\bmedia\s*[=:]\s*(\[[\s\S]{50,}?\]);?/,
    // Try to find array-like structure near "allMedia" keyword (more flexible)
    /\ballMedia\s*[=:]\s*(\[[\s\S]{50,}?\]);?/,
  ];
  
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match && match[1]) {
      // Validate that we got something that looks like an array
      const candidate = match[1].trim();
      if (candidate.startsWith('[') && candidate.endsWith(']')) {
        return candidate;
      }
    }
  }
  
  // Fallback: search for any array that might contain media data
  // Look for patterns like: [{...ID..., ...MediaID..., ...}]
  const fallbackPattern = /(\[[\s\S]*?(?:mediaId|MediaID|ID)[\s\S]*?\])/i;
  const fallbackMatch = fallbackPattern.exec(html);
  if (fallbackMatch && fallbackMatch[1]) {
    const candidate = fallbackMatch[1].trim();
    // Check if it contains media-related fields
    if (candidate.includes('ID') || candidate.includes('mediaId') || candidate.includes('MediaID')) {
      return candidate;
    }
  }
  
  // Additional fallback: look for JSON data in data attributes or window.__INITIAL_STATE__ style
  const jsonPatterns = [
    /data-media\s*=\s*["'](\[[\s\S]*?\])["']/i,
    /window\.__INITIAL_STATE__\s*=\s*\{[\s\S]*?allMedia[\s\S]*?:\s*(\[[\s\S]*?\])/i,
    /"allMedia"\s*:\s*(\[[\s\S]*?\])/i,
    /'allMedia'\s*:\s*(\[[\s\S]*?\])/i,
  ];
  
  for (const pattern of jsonPatterns) {
    const match = pattern.exec(html);
    if (match && match[1]) {
      const candidate = match[1].trim();
      if (candidate.startsWith('[') && candidate.endsWith(']')) {
        return candidate;
      }
    }
  }
  
  return null;
};

// Evaluate the array literal in a sandboxed VM context to avoid running arbitrary page code
const evaluateArrayLiteral = (arrayLiteral) => {
  const context = Object.freeze({});
  const scriptSource = `(${arrayLiteral})`;
  return vm.runInNewContext(scriptSource, context, { timeout: 1000 });
};

// Parse `allMedia` and return the newest version's media id.
// Newest is determined by GoodDate.date (newest), then VersionString, then SortOrder, then ID.
const getNewestMediaId = async (vaultId, htmlInput) => {
  const html = htmlInput || await fetchVaultPageHtml(vaultId);

  const arrayLiteral = extractAllMediaArrayLiteral(html);
  if (!arrayLiteral) {
    // Provide debugging information to help diagnose the issue
    const hasAllMediaKeyword = /allMedia/i.test(html);
    const hasMediaKeyword = /\bmedia\s*=/i.test(html);
    const scriptTags = html.match(/<script[^>]*>[\s\S]*?<\/script>/gi) || [];
    const hasScriptTags = scriptTags.length > 0;
    
    // Try to find any mention of mediaId or similar in the HTML
    const mediaIdMentions = (html.match(/mediaId/gi) || []).length;
    
    let debugInfo = `Could not locate allMedia/media array on the vault page (vaultId: ${vaultId}).`;
    debugInfo += `\n  - HTML contains "allMedia" keyword: ${hasAllMediaKeyword}`;
    debugInfo += `\n  - HTML contains "media" variable: ${hasMediaKeyword}`;
    debugInfo += `\n  - Script tags found: ${hasScriptTags} (${scriptTags.length} total)`;
    debugInfo += `\n  - "mediaId" mentions: ${mediaIdMentions}`;
    
    // If we found script tags, show a snippet of the first one that might contain relevant data
    if (scriptTags.length > 0) {
      for (const script of scriptTags) {
        if (/allMedia|media\s*=|mediaId|versions/i.test(script)) {
          const snippet = script.substring(0, 500).replace(/\s+/g, ' ');
          debugInfo += `\n  - Found relevant script snippet: ${snippet}...`;
          break;
        }
      }
    }
    
    throw new Error(debugInfo);
  }

  const versions = evaluateArrayLiteral(arrayLiteral);
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new Error('Parsed allMedia is empty or not an array.');
  }

  // Choose newest by GoodDate, then VersionString, then SortOrder, then ID
  const score = (entry) => {
    let timeScore = 0;
    const goodDate = entry && entry.GoodDate && (entry.GoodDate.date || entry.GoodDate);
    if (typeof goodDate === 'string') {
      let normalized = goodDate.trim();
      // Normalize common "YYYY-MM-DD HH:mm:ss.ssssss" to ISO by inserting 'T' and appending 'Z' (UTC)
      if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(normalized)) {
        normalized = normalized.replace(' ', 'T') + 'Z';
      }
      const t = Date.parse(normalized);
      if (!Number.isNaN(t)) timeScore = t;
    }

    let versionScore = 0;
    const versionString = entry && (entry.VersionString || entry.Version);
    if (typeof versionString === 'string') {
      const v = parseFloat(versionString.replace(/[^0-9.]+/g, ''));
      if (!Number.isNaN(v)) versionScore = v;
    }

    const sortOrder = Number(entry && entry.SortOrder) || 0;
    const idScore = Number(entry && (entry.ID ?? entry.Id ?? entry.id)) || 0;

    // Weight recency highest, then version, then explicit sort order, then id
    return timeScore * 1e6 + versionScore * 1e3 + sortOrder * 10 + idScore;
  };

  let newest = versions[0];
  let best = score(newest);
  for (let i = 1; i < versions.length; i += 1) {
    const s = score(versions[i]);
    if (s > best) {
      best = s;
      newest = versions[i];
    }
  }
  if (!newest || typeof newest !== 'object') {
    throw new Error('Newest version entry is malformed.');
  }

  const candidateKeys = ['mediaId', 'MediaID', 'ID', 'Id', 'id', 'media_id'];
  for (const key of candidateKeys) {
    if (key in newest && Number(newest[key])) return String(newest[key]);
  }
  for (const [key, value] of Object.entries(newest)) {
    if (/id$/i.test(key) && Number(value)) return String(value);
  }
  throw new Error('Could not determine mediaId from newest version in allMedia.');
};

const downloadFile = async (url, destPath, refererUrl) => {
  // Attempt via fetch first with browser-like headers
  try {
    const res = await fetchWithBrowserHeaders(url, {
      headers: mergeHeaders({
        'Accept': '*/*',
        'Referer': refererUrl || 'https://vimm.net/',
      }),
    });
    if (!res.ok) throw new Error(`Bad response ${res.status}`);
  
  const total = Number(res.headers.get('content-length')) || 0;
  const nodeReadable = Readable.fromWeb(res.body);

    const writeStream = createWriteStream(destPath, { flags: 'w' });
    writeStream.on('error', (e) => {
      console.error('\nWrite stream error:', e);
    });
    writeStream.once('close', () => {
      console.log('\nDownload complete!');
    });
  let downloaded = 0;
  let lastUpdate = Date.now();

  nodeReadable.on('data', (chunk) => {
    downloaded += chunk.length;
    const now = Date.now();
    // Update progress every 100ms to avoid too frequent updates
    if (now - lastUpdate >= 100 || downloaded === total) {
      if (total > 0) {
        const progressBar = renderProgressBar(downloaded, total);
        const downloadedFormatted = formatBytes(downloaded);
        const totalFormatted = formatBytes(total);
        process.stdout.write(`\r${progressBar} ${downloadedFormatted}/${totalFormatted}`);
      } else {
        const downloadedFormatted = formatBytes(downloaded);
        process.stdout.write(`\rDownloading... ${downloadedFormatted}`);
      }
      lastUpdate = now;
    }
  });

    console.log('Download: streaming response to disk...');
    await pipeline(nodeReadable, writeStream);
    // Clear the progress line and show final status
    if (total > 0) {
      const progressBar = renderProgressBar(total, total);
      const totalFormatted = formatBytes(total);
      process.stdout.write(`\r${progressBar} ${totalFormatted}/${totalFormatted}\n`);
    } else {
      const downloadedFormatted = formatBytes(downloaded);
      process.stdout.write(`\rDownloaded: ${downloadedFormatted}\n`);
    }
    // wait a microtick to allow .close event to flush
    await new Promise((r) => setImmediate(r));
    return;
  } catch (primaryErr) {
    // Fallback to https module streaming
    const streamWithAgent = async (insecure) => new Promise((resolve, reject) => {
      try {
        const urlObj = new URL(url);
        const lib = urlObj.protocol === 'http:' ? http : https;
        const req = lib.request({
          method: 'GET',
          protocol: urlObj.protocol,
          hostname: urlObj.hostname,
          port: urlObj.port || (urlObj.protocol === 'http:' ? 80 : 443),
          path: urlObj.pathname + urlObj.search,
          headers: mergeHeaders({
            'Accept': '*/*',
            'Referer': refererUrl || 'https://vimm.net/',
          }),
          agent: urlObj.protocol === 'http:'
            ? new http.Agent({ keepAlive: false })
            : new https.Agent({
                keepAlive: false,
                rejectUnauthorized: !insecure,
                servername: urlObj.hostname,
                checkServerIdentity: insecure ? () => undefined : undefined,
              }),
        }, async (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            return reject(new Error(`HTTPS download failed (status ${res.statusCode}) for ${url}`));
          }
          const total = Number(res.headers['content-length']) || 0;
          const writeStream = createWriteStream(destPath, { flags: 'w' });
          writeStream.on('error', (e) => {
            console.error('\nWrite stream error (fallback):', e);
          });
          writeStream.once('close', () => {
            console.log('\nDownload complete!');
          });
          console.log('Download (fallback): streaming response to disk...');
          
          let downloaded = 0;
          let lastUpdate = Date.now();
          
          res.on('data', (chunk) => {
            downloaded += chunk.length;
            const now = Date.now();
            // Update progress every 100ms to avoid too frequent updates
            if (now - lastUpdate >= 100 || downloaded === total) {
              if (total > 0) {
                const progressBar = renderProgressBar(downloaded, total);
                const downloadedFormatted = formatBytes(downloaded);
                const totalFormatted = formatBytes(total);
                process.stdout.write(`\r${progressBar} ${downloadedFormatted}/${totalFormatted}`);
              } else {
                const downloadedFormatted = formatBytes(downloaded);
                process.stdout.write(`\rDownloading... ${downloadedFormatted}`);
              }
              lastUpdate = now;
            }
          });
          
          await pipeline(res, writeStream);
          // Clear the progress line and show final status
          if (total > 0) {
            const progressBar = renderProgressBar(total, total);
            const totalFormatted = formatBytes(total);
            process.stdout.write(`\r${progressBar} ${totalFormatted}/${totalFormatted}\n`);
          } else {
            const downloadedFormatted = formatBytes(downloaded);
            process.stdout.write(`\rDownloaded: ${downloadedFormatted}\n`);
          }
          await new Promise((r) => setImmediate(r));
          resolve();
        });
        req.on('error', reject);
        req.end();
      } catch (fallbackErr) {
        reject(fallbackErr);
      }
    });
    try {
      await streamWithAgent(false);
    } catch (secureErr) {
      try {
        await streamWithAgent(true);
      } catch (insecureErr) {
        const message = (primaryErr && primaryErr.message) || String(primaryErr);
        const secureMessage = (secureErr && secureErr.message) || String(secureErr);
        const insecureMessage = (insecureErr && insecureErr.message) || String(insecureErr);
        throw new Error(`Failed to download ${url}: primary=${message}; secureFallback=${secureMessage}; insecureFallback=${insecureMessage}`);
      }
    }
  }
};

// Recursively walk a directory tree and collect files matching an extension
const findFilesByExtension = async (rootDir, extensionLower) => {
  const results = [];
  const stack = [rootDir];
  while (stack.length) {
    const current = stack.pop();
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      const nameLower = entry.name.toLowerCase();
      if (nameLower.endsWith(extensionLower)) results.push(fullPath);
    }
  }
  return results;
};

// Attempt to find an available extractor command and return a runner
const getExtractor = async () => {
  // Ordered by preference
  const candidates = [
    { cmd: '7zz', type: '7z' },
    { cmd: '7z', type: '7z' },
    { cmd: '7za', type: '7z' },
    { cmd: 'bsdtar', type: 'bsdtar' },
    { cmd: 'unar', type: 'unar' },
  ];

  const isAvailable = (command) => new Promise((resolve) => {
    const child = spawn('which', [command]);
    child.on('exit', (code) => resolve(code === 0));
    child.on('error', () => resolve(false));
  });

  for (const c of candidates) {
    // eslint-disable-next-line no-await-in-loop
    if (await isAvailable(c.cmd)) {
      return c;
    }
  }
  return null;
};

// Run a child process and capture completion
const runCommand = (command, args, options = {}) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { stdio: 'inherit', ...options });
  child.on('error', reject);
  child.on('exit', (code) => {
    if (code === 0) resolve();
    else reject(new Error(`${command} exited with code ${code}`));
  });
});

// Extract a .7z archive to a destination directory using any available extractor
const extractArchive7z = async (archivePath, destDir) => {
  const extractor = await getExtractor();
  if (!extractor) {
    throw new Error('No extractor found. Please install one of: 7zz, 7z, 7za, bsdtar, unar');
  }

  if (!existsSync(destDir)) {
    await fsMkdir(destDir, { recursive: true });
  }

  if (extractor.type === '7z') {
    // 7z/7za/7zz: extract with full paths, overwrite, quiet
    await runCommand(extractor.cmd, ['x', '-y', `-o${destDir}`, archivePath]);
    return;
  }
  if (extractor.type === 'bsdtar') {
    await runCommand('bsdtar', ['-x', '-f', archivePath, '-C', destDir]);
    return;
  }
  if (extractor.type === 'unar') {
    await runCommand('unar', ['-o', destDir, '-quiet', archivePath]);
    return;
  }
  throw new Error('Extractor resolution reached an unexpected state.');
};

const main = async () => {
  // Display disk space statistics
  console.log('Checking disk space...');
  const diskSpace = await getDiskSpace(drivePath);
  if (diskSpace) {
    const freeFormatted = formatBytes(diskSpace.free);
    const totalFormatted = formatBytes(diskSpace.total);
    const usedFormatted = formatBytes(diskSpace.used);
    const freePercent = ((diskSpace.free / diskSpace.total) * 100).toFixed(1);
    console.log(`Drive: ${drivePath}`);
    console.log(`  Total: ${totalFormatted}`);
    console.log(`  Used:  ${usedFormatted}`);
    console.log(`  Free:  ${freeFormatted} (${freePercent}%)`);
    console.log('');
  } else {
    console.log('Could not retrieve disk space information.');
    console.log('');
  }

  // Fetch page once and reuse for title and media id parsing
  const html = await fetchVaultPageHtml(vaultId);
  const gameTitle = getGameTitleFromHtml(html, `game-${vaultId}`);

  // Determine the newest version media id from the same HTML
  const mediaId = await getNewestMediaId(vaultId, html);

  // Build destination path and ensure file name is safe
  const folderName = "wbfs/" + safeFileName(gameTitle, gameId);
  await mkdir(join(drivePath, folderName), { recursive: true });
  const destPath = join(drivePath, folderName, gameId + '.wbfs');

  console.log(`Downloading game: ${gameTitle}`);
  
  // Always use the newest version's media id
  const downloadUrl = `https://dl3.vimm.net/?mediaId=${mediaId}`;
  const tempDir = join(drivePath, 'tmp_vimm_extract');
  await mkdir(tempDir, { recursive: true });
  const archivePath = join(tempDir, `${gameId}.7z`);

  console.log('Step 1/4: Downloading archive to temp...');
  await downloadFile(downloadUrl, archivePath, `https://vimm.net/vault/${vaultId}`);

  console.log('Step 2/4: Extracting archive...');
  const extractDir = join(tempDir, `${gameId}_extracted`);
  await mkdir(extractDir, { recursive: true });
  await extractArchive7z(archivePath, extractDir);

  console.log('Step 3/4: Locating .wbfs inside extracted contents...');
  const wbfsFiles = await findFilesByExtension(extractDir, '.wbfs');
  if (!wbfsFiles.length) {
    throw new Error('No .wbfs file found inside the downloaded archive.');
  }

  // Prefer the largest .wbfs if multiple candidates exist
  let chosen = wbfsFiles[0];
  let chosenSize = (await fsStat(chosen)).size;
  for (let i = 1; i < wbfsFiles.length; i += 1) {
    const size = (await fsStat(wbfsFiles[i])).size;
    if (size > chosenSize) {
      chosen = wbfsFiles[i];
      chosenSize = size;
    }
  }

  console.log(`Found .wbfs: ${chosen}. Moving to ${destPath}...`);
  await fsRename(chosen, destPath);

  console.log('Step 4/4: Cleaning up temp files...');
  try { await rm(tempDir, { recursive: true, force: true }); } catch {}
  console.log('All done.');
};

main().catch((e) => {
  console.error('Error:', e.message);
  process.exit(1);
});
