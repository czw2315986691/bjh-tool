'use strict';

/**
 * 解析各种代理分享链接，统一成内部结构：
 * { protocol, host, port, auth:{user,pass}|null, name, raw }
 * 浏览器能直连的只有 socks5/http；其余需要 sing-box 内核。
 */

function b64decode(s) {
  try {
    return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  } catch {
    return '';
  }
}

function safeName(fallback) {
  return String(fallback || '').slice(0, 40);
}

function parseUrl(link) {
  try {
    return new URL(link);
  } catch {
    return null;
  }
}

/** 解析一条分享链接 */
function parseLink(raw) {
  const text = String(raw || '').trim();
  if (!text) return { ok: false, error: '空链接' };

  const scheme = text.split('://')[0].toLowerCase();

  // socks5 / http(s)：浏览器可直接用
  if (scheme === 'socks5' || scheme === 'socks5h' || scheme === 'http' || scheme === 'https') {
    const u = parseUrl(text);
    if (!u) return { ok: false, error: '链接格式不对' };
    return {
      ok: true,
      browserDirect: true,
      protocol: scheme === 'socks5h' ? 'socks5' : scheme,
      host: u.hostname,
      port: Number(u.port) || (scheme === 'https' ? 443 : 1080),
      auth: u.username ? { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) } : null,
      name: safeName(decodeURIComponent(u.hash.replace('#', '')) || `${u.hostname}:${u.port}`),
      raw: text,
      linkScheme: scheme,
      remoteDns: scheme === 'socks5h',
    };
  }

  // hysteria2 / hy2
  if (scheme === 'hysteria2' || scheme === 'hy2') {
    const u = parseUrl(text);
    if (!u) return { ok: false, error: 'hysteria2 链接格式不对' };
    const q = u.searchParams;
    return {
      ok: true,
      browserDirect: false,
      protocol: 'hysteria2',
      host: u.hostname,
      port: Number(u.port) || 443,
      auth: { user: '', pass: decodeURIComponent(u.username || u.password || '') },
      name: safeName(decodeURIComponent(u.hash.replace('#', '')) || u.hostname),
      extra: {
        sni: q.get('sni') || q.get('peer') || '',
        insecure: q.get('insecure') === '1' || q.get('allowInsecure') === '1',
        obfs: q.get('obfs') || '',
        obfsPassword: q.get('obfs-password') || q.get('obfsPassword') || '',
        up: q.get('up') || '',
        down: q.get('down') || '',
      },
      raw: text,
      linkScheme: scheme,
    };
  }

  // trojan
  if (scheme === 'trojan') {
    const u = parseUrl(text);
    if (!u) return { ok: false, error: 'trojan 链接格式不对' };
    const q = u.searchParams;
    return {
      ok: true,
      browserDirect: false,
      protocol: 'trojan',
      host: u.hostname,
      port: Number(u.port) || 443,
      auth: { user: '', pass: decodeURIComponent(u.username || '') },
      name: safeName(decodeURIComponent(u.hash.replace('#', '')) || u.hostname),
      extra: { sni: q.get('sni') || q.get('peer') || u.hostname, insecure: q.get('allowInsecure') === '1' },
      raw: text,
      linkScheme: scheme,
    };
  }

  // vless
  if (scheme === 'vless') {
    const u = parseUrl(text);
    if (!u) return { ok: false, error: 'vless 链接格式不对' };
    const q = u.searchParams;
    return {
      ok: true,
      browserDirect: false,
      protocol: 'vless',
      host: u.hostname,
      port: Number(u.port) || 443,
      auth: { user: u.username, pass: '' },
      name: safeName(decodeURIComponent(u.hash.replace('#', '')) || u.hostname),
      extra: {
        type: q.get('type') || 'tcp',
        security: q.get('security') || 'none',
        sni: q.get('sni') || q.get('peer') || '',
        path: q.get('path') || '/',
        host: q.get('host') || '',
        flow: q.get('flow') || '',
        pbk: q.get('pbk') || '',
        sid: q.get('sid') || '',
      },
      raw: text,
      linkScheme: scheme,
    };
  }

  // vmess（整体 base64 的 json）
  if (scheme === 'vmess') {
    const body = text.slice('vmess://'.length);
    let json;
    try {
      json = JSON.parse(b64decode(body));
    } catch {
      return { ok: false, error: 'vmess 内容无法解析' };
    }
    return {
      ok: true,
      browserDirect: false,
      protocol: 'vmess',
      host: json.add,
      port: Number(json.port) || 443,
      auth: { user: json.id, pass: '' },
      name: safeName(json.ps || json.add),
      extra: {
        aid: json.aid || '0',
        scy: json.scy || 'auto',
        net: json.net || 'tcp',
        tls: json.tls || '',
        host: json.host || '',
        path: json.path || '/',
        sni: json.sni || '',
      },
      raw: text,
      linkScheme: scheme,
    };
  }

  // ss
  if (scheme === 'ss') {
    let body = text.slice('ss://'.length);
    let name = '';
    const hashIdx = body.indexOf('#');
    if (hashIdx >= 0) {
      name = decodeURIComponent(body.slice(hashIdx + 1));
      body = body.slice(0, hashIdx);
    }
    let method = '';
    let password = '';
    let host = '';
    let port = 0;
    const atIdx = body.lastIndexOf('@');
    if (atIdx >= 0) {
      const userinfo = b64decode(body.slice(0, atIdx));
      const [m, p] = userinfo.split(':');
      method = m;
      password = p;
      const hostPart = body.slice(atIdx + 1).split('?')[0];
      const hp = hostPart.split(':');
      host = hp[0];
      port = Number(hp[1]) || 8388;
    } else {
      const json = b64decode(body.split('?')[0]);
      return { ok: false, error: '暂不支持这种 ss 写法：' + json.slice(0, 20) };
    }
    return {
      ok: true,
      browserDirect: false,
      protocol: 'shadowsocks',
      host,
      port,
      auth: { user: method, pass: password },
      name: safeName(name || host),
      extra: { method },
      raw: text,
      linkScheme: scheme,
    };
  }

  return { ok: false, error: '不支持的协议：' + scheme };
}

/** 浏览器直连用的 proxy 参数（仅 socks5/http 有效） */
function toPlaywrightProxy(node) {
  if (!node || !node.ok || !node.browserDirect) return null;
  const server = `${node.protocol}://${node.host}:${node.port}`;
  const out = { server };
  if (node.auth && node.auth.user) {
    out.username = node.auth.user;
    out.password = node.auth.pass || '';
  }
  return out;
}

module.exports = { parseLink, toPlaywrightProxy };
