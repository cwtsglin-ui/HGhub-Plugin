export const meta = {
  id: 'yeguo.source',
  name: '野果短剧',
  version: '1.0.0',
  protocol: 1,
  updateUrl: 'https://raw.githubusercontent.com/cwtsglin-ui/HGhub-Plugin/main/plugins/yeguo.source.js',
  description: '野果短剧（yeguodj.com）：首页分区、主题/设定/背景/时间筛选、原创与周月榜、搜索、详情、多线路 HLS 直连。封面走站点 AES-CBC 图床协议；接口走 AES 加密信封；只下发正片流，不带站点弹窗与贴片广告。',
  author: 'cwtsglin-ui',
  homepage: 'https://github.com/cwtsglin-ui/HGhub-Plugin',
  kind: 'source',
  mature: true,
  // 站点有大量随机镜像子域，matchUrl 另行按后缀识别；这里给出主域。
  linkDomains: ['yeguodj.com', 'www.yeguodj.com', 'zdqswtdh.cc'],
  defaultHeaders: {
    Referer: 'https://yeguodj.com/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  },
  timeouts: { read: 15, playback: 20 },
};

const SITE = 'https://yeguodj.com';
const API_BASE = 'https://www.yeguodj.com/api.php';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// 站点 /_nuxt 里的默认加密配置：
//   接口信封 AES-128-CBC / PKCS7，key/iv 为 16 字节 ASCII；
//   图床封面同一套 key/iv（PKCS7），由宿主原生 aes-cbc transform 解密。
const API_KEY_ASCII = '2acf7e91e9864673';
const API_IV_ASCII = '1c29882d3ddfcfd6';
const IMAGE_KEY_ASCII = 'f5d965df75336270';
const IMAGE_IV_ASCII = '97b60394abc2fbe1';

const SORTS = [
  { id: 'latest', label: '最新' },
  { id: 'hot', label: '最热' },
];

const RANK_TYPES = [
  { id: 'rank:week', label: '周榜' },
  { id: 'rank:month', label: '月榜' },
];

// 播放地址里 auth_key 的前缀是签名签发时刻，CDN 按窗口放行；与 access.valid_until 取小。
const STREAM_TTL_MS = 600 * 1000;

const CATEGORY_TTL_MS = 30 * 60 * 1000;

export default function (hg) {
  let keyBytes = null;
  let ivBytes = null;
  let imageKeyB64 = null;
  let imageIvB64 = null;
  let cateCache = null;

  function fail(code, message, extra) {
    throw new hg.PluginError(code, message, extra);
  }

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }

  function pageOf(cursor) {
    const n = parseInt(cursor || '1', 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  function sizeOf(limit) {
    const n = parseInt(limit, 10);
    if (!Number.isFinite(n) || n <= 0) return 20;
    return Math.min(n, 50);
  }

  function headers() {
    return {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': UA,
      Referer: SITE + '/',
      Origin: SITE,
    };
  }

  // ---- 接口信封解密 --------------------------------------------------------

  function decryptParams() {
    if (!keyBytes) {
      keyBytes = hg.codec.utf8Encode(API_KEY_ASCII);
      ivBytes = hg.codec.utf8Encode(API_IV_ASCII);
    }
    return { key: keyBytes, iv: ivBytes };
  }

  function decryptEnvelope(encoded) {
    const p = decryptParams();
    const raw = hg.codec.base64Decode(String(encoded).replace(/ /g, '+'));
    const plain = hg.crypto.aesDecrypt({ mode: 'cbc', key: p.key, iv: p.iv, padding: 'pkcs7' }, raw);
    return JSON.parse(hg.codec.utf8Decode(plain));
  }

  function classify(msg) {
    if (!msg) return 'UPSTREAM_ERROR';
    if (msg.indexOf('无效') >= 0) return 'INVALID_ARGUMENT';
    if (msg.indexOf('不存在') >= 0 || msg.indexOf('未找到') >= 0) return 'NOT_FOUND';
    return 'UPSTREAM_ERROR';
  }

  async function api(path, params, ctx) {
    const form = {};
    if (params) {
      for (const k of Object.keys(params)) {
        const v = params[k];
        if (v === undefined || v === null || v === '') continue;
        form[k] = String(v);
      }
    }
    const reqHeaders = headers();
    reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
    const res = await hg.http.fetch({
      url: API_BASE + path,
      method: 'POST',
      headers: reqHeaders,
      body: { form: form },
      responseType: 'json',
      timeoutMs: 15000,
      retry: 0,
      signal: ctx && ctx.signal,
    });
    if (!res.ok) {
      if (res.status === 404) fail('NOT_FOUND', '内容不存在');
      fail('UPSTREAM_ERROR', '站点暂时不可用（HTTP ' + res.status + '）');
    }
    const outer = res.data;
    if (!outer || typeof outer !== 'object') fail('UPSTREAM_CHANGED', '接口返回结构已变化');
    if (typeof outer.errcode === 'number' && outer.errcode !== 0) {
      const msg = typeof outer.msg === 'string' ? outer.msg : '';
      fail(classify(msg), msg || '接口返回失败');
    }
    if (typeof outer.data !== 'string' || !outer.data) {
      const msg = typeof outer.msg === 'string' ? outer.msg : '';
      if (msg) fail(classify(msg), msg);
      fail('UPSTREAM_CHANGED', '接口数据结构已变化');
    }
    let inner;
    try {
      inner = decryptEnvelope(outer.data);
    } catch (err) {
      fail('UPSTREAM_CHANGED', '接口解密失败');
    }
    if (!inner || typeof inner.status !== 'number') fail('UPSTREAM_CHANGED', '接口解密结构已变化');
    if (inner.status !== 1) {
      const msg = typeof inner.msg === 'string' ? inner.msg : '';
      fail(classify(msg), msg || '接口返回失败');
    }
    return inner.data === undefined ? null : inner.data;
  }

  // ---- 封面 ----------------------------------------------------------------

  function isEncryptedImageHost(host) {
    const h = String(host || '').toLowerCase();
    return h === 'pic.biacea.cn' || h.indexOf('pic.') === 0;
  }

  function coverRef(url) {
    if (typeof url !== 'string' || !url) return undefined;
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch (err) {
      return url;
    }
    if (!isEncryptedImageHost(host)) return url;
    if (!imageKeyB64) {
      imageKeyB64 = hg.codec.base64Encode(IMAGE_KEY_ASCII);
      imageIvB64 = hg.codec.base64Encode(IMAGE_IV_ASCII);
    }
    return {
      url: url,
      transform: { type: 'aes-cbc', key: imageKeyB64, iv: imageIvB64, padding: 'pkcs7' },
    };
  }

  // ---- 数据映射 ------------------------------------------------------------

  function tagsOf(raw) {
    if (!Array.isArray(raw)) return undefined;
    const out = [];
    for (let i = 0; i < raw.length && out.length < 20; i++) {
      const t = raw[i];
      const name = typeof t === 'string' ? t : t && (t.name || t.title);
      if (!name) continue;
      out.push(String(name).slice(0, 30));
    }
    return out.length ? out : undefined;
  }

  function badgeOf(raw) {
    const b = raw && raw.badge;
    if (b && typeof b === 'object' && typeof b.text === 'string' && b.text) return b.text.slice(0, 8);
    if (raw && raw.original === 1) return '原创';
    if (raw && typeof raw.serialize_status_text === 'string' && raw.serialize_status_text === '完结') return '完结';
    if (raw && num(raw.rank) != null && num(raw.rank) > 0) return '#' + num(raw.rank);
    return undefined;
  }

  function episodeEntryId(raw) {
    const id = raw && (raw.latest_episode_id != null ? raw.latest_episode_id : raw.episode_id);
    if (id == null) return undefined;
    const s = String(id);
    return s && s !== '0' ? s : undefined;
  }

  function mediaItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const rawId = raw.video_id != null ? raw.video_id : raw.id;
    const id = rawId != null ? String(rawId) : '';
    const title = String(raw.title || '').trim();
    if (!id || !title) return null;

    const item = { id: id, title: title, type: 'short' };

    const cover = coverRef(raw.cover || raw.cover_img);
    if (cover) item.cover = cover;
    const desc = raw.description || raw.intro;
    if (desc) item.description = String(desc);

    const tags = tagsOf(raw.tags);
    if (tags) item.tags = tags;

    const score = num(raw.score);
    if (score != null && score > 0) item.score = score;

    const episodeCount = num(raw.episode_count != null ? raw.episode_count : raw.episodes);
    if (episodeCount != null && episodeCount > 0) {
      item.episodeCount = episodeCount;
      item.totalEpisodes = episodeCount;
    }

    if (raw.serialize_status === 2 || raw.serialize_status === true) item.status = 'finished';
    else if (raw.serialize_status === 1 || raw.serialize_status === false) item.status = 'ongoing';

    const stats = {};
    const plays = num(raw.play_count) != null ? num(raw.play_count) : num(raw.hot);
    if (plays != null) {
      stats.plays = plays;
      stats.hot = plays;
    }
    const likes = num(raw.like_count);
    if (likes != null) stats.likes = likes;
    const favorites = num(raw.collect_count) != null ? num(raw.collect_count) : num(raw.chase_count);
    if (favorites != null) stats.favorites = favorites;
    const comments = num(raw.comment_count);
    if (comments != null) stats.comments = comments;
    if (Object.keys(stats).length) item.stats = stats;

    const badge = badgeOf(raw);
    if (badge) item.badge = badge;

    const epId = episodeEntryId(raw);
    if (epId) item.entryEpisodeId = epId;

    const published = num(raw.created_at);
    if (published != null) item.publishedAt = published;

    return item;
  }

  function mapItems(rows) {
    const out = [];
    const seen = {};
    if (!Array.isArray(rows)) return out;
    for (let i = 0; i < rows.length && out.length < 100; i++) {
      const item = mediaItem(rows[i]);
      if (!item || seen[item.id]) continue;
      seen[item.id] = true;
      out.push(item);
    }
    return out;
  }

  function nextOf(data, page) {
    if (!data || typeof data !== 'object') return null;
    if (typeof data.has_more === 'boolean') return data.has_more ? String(page + 1) : null;
    const totalPages = num(data.total_pages);
    if (totalPages != null) return page < totalPages ? String(page + 1) : null;
    const total = num(data.total);
    const limit = num(data.limit) || 20;
    if (total != null) return page * limit < total ? String(page + 1) : null;
    return null;
  }

  function pageResult(data, page) {
    return { items: mapItems(data && data.list), next: nextOf(data, page) };
  }

  // 站点列表存在非视频模块（广告/公告/下载等），只保留视频列表并过滤空模块
  function isVideoModule(mod) {
    if (!mod || typeof mod !== 'object') return false;
    if (mod.data_type !== 1) return false;
    const label = String(mod.code || '') + ' ' + String(mod.title || '');
    if (/广告|推广|下载|弹窗|公告|app/i.test(label)) return false;
    return Array.isArray(mod.items) && mod.items.length > 0;
  }

  // ---- 播放地址 ------------------------------------------------------------

  function authExpiry(url) {
    const m = String(url || '').match(/[?&]auth_key=(\d{9,})-/);
    if (!m) return null;
    const ts = Number(m[1]);
    if (!Number.isFinite(ts) || ts <= 0) return null;
    return ts * 1000 + STREAM_TTL_MS;
  }

  function streamHeaders() {
    return { Referer: SITE + '/', 'User-Agent': UA };
  }

  async function playFor(mediaId, episodeId, ctx) {
    try {
      return await api('/api/playlet/play', { video_id: mediaId, episode_id: episodeId }, ctx);
    } catch (err) {
      if (!err || (err.code !== 'NOT_FOUND' && err.code !== 'INVALID_ARGUMENT' && err.code !== 'UPSTREAM_ERROR')) throw err;
      // 粘贴链接里的 ep-N 是集号不是 episode id：取详情把集号映射成真实 id 再试一次。
      let detail;
      try {
        detail = await api('/api/playlet/detail', { video_id: mediaId }, ctx);
      } catch (e2) {
        throw err;
      }
      const eps = Array.isArray(detail && detail.episodes) ? detail.episodes : [];
      for (let i = 0; i < eps.length; i++) {
        const ep = eps[i];
        if (!ep) continue;
        if (String(ep.sort) === String(episodeId) || String(ep.id) === String(episodeId)) {
          return api('/api/playlet/play', { video_id: mediaId, episode_id: ep.id }, ctx);
        }
      }
      throw err;
    }
  }

  // ---- 分类 ----------------------------------------------------------------

  async function loadFilters(ctx) {
    if (cateCache && Date.now() - cateCache.at < CATEGORY_TTL_MS) return cateCache;
    const data = await api('/api/theater/exploreList', { page: 1, limit: 1 }, ctx);
    const filters = data && Array.isArray(data.filters) ? data.filters : [];
    cateCache = { at: Date.now(), filters: filters };
    return cateCache;
  }

  function categoryTree(filters) {
    const out = [{ id: 'all', label: '全部', sorts: SORTS }];
    for (let i = 0; i < filters.length; i++) {
      const f = filters[i];
      if (!f || typeof f.key !== 'string' || !Array.isArray(f.options)) continue;
      // recommend 是排序维度（最新/最热），已由 SORTS 表达，不重复成分类
      if (f.key === 'recommend') continue;
      const children = [];
      for (let j = 0; j < f.options.length; j++) {
        const o = f.options[j];
        if (!o || o.value == null) continue;
        children.push({ id: f.key + ':' + o.value, label: String(o.name || o.value) });
      }
      if (children.length) out.push({ id: f.key, label: String(f.title || f.key), children: children });
    }
    out.push({ id: 'original', label: '野果原创', sorts: SORTS });
    out.push({ id: 'ranks', label: '排行榜', children: RANK_TYPES });
    return out;
  }

  // ---- 插件对象 ------------------------------------------------------------

  return {
    endpoints: {
      list() {
        return [{ id: 'main', label: '主站', url: SITE }];
      },
    },

    home: {
      async getSections(params, ctx) {
        const data = await api('/api/home/homePage', {}, ctx);
        const sections = [];

        const top = mapItems(data && data.top_list);
        if (top.length) {
          sections.push({
            id: 'top',
            title: '热播推荐',
            layout: 'banner',
            imageAspect: 'portrait',
            items: top.slice(0, 8).map(function (it) {
              const copy = Object.assign({}, it);
              if (!copy.backdrop && copy.cover) copy.backdrop = copy.cover;
              return copy;
            }),
          });
        }

        const modules = data && data.modules && Array.isArray(data.modules.list) ? data.modules.list : [];
        for (let i = 0; i < modules.length; i++) {
          const mod = modules[i];
          if (!isVideoModule(mod)) continue;
          const items = mapItems(mod.items);
          if (!items.length) continue;
          sections.push({
            id: 'mod:' + String(mod.code || mod.id),
            title: String(mod.title || '推荐'),
            layout: 'grid',
            imageAspect: 'portrait',
            items: items,
            more: false,
          });
        }

        if (!sections.length) fail('UPSTREAM_ERROR', '首页暂时没有内容');
        return { items: sections, next: null };
      },

      async listSection(params, ctx) {
        const id = String((params && params.sectionId) || '');
        const page = pageOf(params && params.cursor);
        const size = sizeOf(params && params.limit);
        if (id === 'latest' || id === 'hot' || id === 'top') {
          const data = await api('/api/theater/exploreList', {
            page: page,
            limit: size,
            recommend: id === 'hot' ? 2 : 1,
          }, ctx);
          return pageResult(data, page);
        }
        return { items: [], next: null };
      },
    },

    feed: {
      async list(params, ctx) {
        const page = pageOf(params && params.cursor);
        const size = sizeOf(params && params.limit);
        const data = await api('/api/theater/exploreList', { page: page, limit: size }, ctx);
        return pageResult(data, page);
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const cache = await loadFilters(ctx);
        return categoryTree(cache.filters || []);
      },

      getFilters(params) {
        return { sorts: SORTS };
      },

      async list(params, ctx) {
        const id = String((params && params.categoryId) || 'all');
        const page = pageOf(params && params.cursor);
        const size = sizeOf(params && params.limit);
        const sort = params && params.sort;

        if (id === 'original') {
          const data = await api('/api/theater/originalList', { page: page, limit: size }, ctx);
          return pageResult(data, page);
        }

        if (id === 'ranks' || id.indexOf('rank:') === 0) {
          const rank = id === 'ranks' ? 'week' : id.slice(5);
          const data = await api('/api/theater/videoRank', { page: page, limit: size, rank: rank }, ctx);
          return pageResult(data, page);
        }

        const query = { page: page, limit: size };
        if (sort === 'hot') query.recommend = 2;
        else if (sort === 'latest') query.recommend = 1;

        if (id !== 'all') {
          const parts = id.split(':');
          const key = parts[0];
          const val = parts.length > 1 ? parts[1] : '';
          if ((key === 'theme' || key === 'setting' || key === 'background' || key === 'time') && val) {
            query[key] = val;
          } else if (key === 'recommend') {
            if (val) query.recommend = val;
          }
        }

        const data = await api('/api/theater/exploreList', query, ctx);
        return pageResult(data, page);
      },
    },

    search: {
      async search(params, ctx) {
        const q = String((params && params.query) || '').trim();
        if (!q) return { items: [], next: null };
        const page = pageOf(params && params.cursor);
        const size = sizeOf(params && params.limit);
        const data = await api('/api/search/result', { keyword: q, page: page, limit: size }, ctx);
        return pageResult(data, page);
      },

      async trending(params, ctx) {
        try {
          const data = await api('/api/search/home', {}, ctx);
          const out = [];
          const terms = data && Array.isArray(data.hot_terms) ? data.hot_terms : [];
          for (let i = 0; i < terms.length; i++) {
            const w = typeof terms[i] === 'string' ? terms[i] : terms[i] && (terms[i].word || terms[i].name || terms[i].title);
            if (w) out.push(String(w));
          }
          if (out.length) return out;
          const recs = data && Array.isArray(data.hot_recommends) ? data.hot_recommends : [];
          for (let i = 0; i < recs.length && out.length < 10; i++) {
            if (recs[i] && recs[i].title) out.push(String(recs[i].title));
          }
          return out;
        } catch (err) {
          if (err && err.code === 'CANCELLED') throw err;
          return [];
        }
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = String((params && params.id) || '').trim();
        if (!id) fail('INVALID_ARGUMENT', '缺少作品 ID');

        const data = await api('/api/playlet/detail', { video_id: id }, ctx);
        if (!data || typeof data !== 'object') fail('UPSTREAM_CHANGED', '详情结构已变化');

        const item = mediaItem(data);
        if (!item) fail('UPSTREAM_CHANGED', '详情结构已变化');

        const episodes = [];
        const rows = Array.isArray(data.episodes) ? data.episodes : [];
        for (let i = 0; i < rows.length; i++) {
          const ep = rows[i];
          if (!ep || ep.id == null) continue;
          const sort = num(ep.sort);
          const e = {
            id: String(ep.id),
            index: i + 1,
            episodeNumber: sort != null ? sort : i + 1,
            label: String(sort != null ? sort : i + 1),
          };
          if (ep.title) e.title = String(ep.title);
          const dur = num(ep.duration);
          if (dur != null && dur > 0) e.durationSec = dur;
          const access = ep.access;
          if (access && typeof access === 'object' && access.can_play === false) {
            e.locked = true;
            e.lockReason = access.state === 'trial' ? '试看结束' : '暂不可播';
          }
          episodes.push(e);
        }
        episodes.sort(function (a, b) { return a.index - b.index; });

        if (!episodes.length) {
          const count = num(data.episode_count) || 1;
          for (let n = 1; n <= count && n <= 5000; n++) {
            episodes.push({ id: String(n), index: n, episodeNumber: n, label: String(n) });
          }
        }

        const people = [];
        const actors = Array.isArray(data.actor_list) ? data.actor_list : [];
        for (let i = 0; i < actors.length && people.length < 20; i++) {
          const a = actors[i];
          const name = typeof a === 'string' ? a : a && (a.name || a.actor_name);
          if (name) people.push({ name: String(name), role: '演员' });
        }

        const detail = Object.assign({}, item, {
          playlists: [{ id: 'main', label: '正片', kind: 'main', episodes: episodes }],
        });
        if (people.length) detail.people = people;
        if (!detail.episodeCount) detail.episodeCount = episodes.length;
        detail.totalEpisodes = Math.max(detail.totalEpisodes || 0, episodes.length);
        detail.interaction = {
          liked: false,
          favorited: data.is_collected === true,
        };
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const mediaId = String((params && params.mediaId) || '').trim();
        if (!mediaId) fail('INVALID_ARGUMENT', '缺少作品 ID');
        const episodeId = String((params && params.episodeId) || '').trim();
        if (!episodeId) fail('INVALID_ARGUMENT', '缺少分集 ID');

        const data = await playFor(mediaId, episodeId, ctx);
        if (!data || typeof data !== 'object') fail('UPSTREAM_CHANGED', '播放结构已变化');

        const lines = Array.isArray(data.video_lines) ? data.video_lines.filter(function (l) {
          return l && typeof l.url === 'string' && l.url;
        }) : [];
        const servers = [];
        for (let i = 0; i < lines.length; i++) {
          servers.push({ id: 'line' + (i + 1), label: lines[i].name ? String(lines[i].name) : '线路' + (i + 1) });
        }

        let chosen = 0;
        const wanted = params && params.serverId;
        if (wanted) {
          const m = String(wanted).match(/^line(\d+)$/);
          if (m) chosen = Math.max(0, Math.min(lines.length - 1, parseInt(m[1], 10) - 1));
        }

        const chosenLine = lines[chosen] || null;
        const mainUrl = (chosenLine && chosenLine.url) || (typeof data.video_url === 'string' ? data.video_url : '');
        const serverId = servers[chosen] ? servers[chosen].id : undefined;

        const streams = [];
        const seen = {};
        function push(url, label, codec) {
          if (typeof url !== 'string' || !url || seen[url]) return;
          seen[url] = true;
          const s = {
            url: url,
            kind: 'media',
            format: /\.m3u8(\?|$)/i.test(url) ? 'hls' : 'progressive',
            label: label,
            headers: streamHeaders(),
          };
          if (codec) s.codec = codec;
          if (serverId) s.serverId = serverId;
          streams.push(s);
        }

        push(mainUrl, '正片');
        push(data.video_url_h265, 'HEVC', 'hevc');

        if (!streams.length) fail('CONTENT_LOCKED', '没拿到播放地址，可能尚未更新');

        const out = { streams: streams };
        if (servers.length > 1) out.servers = servers;

        let expireMs = null;
        for (let i = 0; i < streams.length; i++) {
          const t = authExpiry(streams[i].url);
          if (t != null && (expireMs == null || t < expireMs)) expireMs = t;
        }
        const access = data.access && typeof data.access === 'object' ? data.access : null;
        const validUntil = access ? num(access.valid_until) : null;
        if (validUntil != null && validUntil > 0) {
          const t = validUntil * 1000;
          if (expireMs == null || t < expireMs) expireMs = t;
        }
        if (expireMs != null) expireMs -= 60 * 1000;
        if (expireMs != null && expireMs > Date.now()) out.expiresAt = expireMs;

        return out;
      },

      matchUrl(params) {
        let u;
        try {
          u = new URL(String((params && params.url) || ''));
        } catch (err) {
          return null;
        }
        const host = u.hostname.toLowerCase().replace(/^www\./, '');
        const known = host === 'yeguodj.com' || /(^|\.)zdqswtdh\.cc$/.test(host);
        if (!known) return null;

        const detailMatch = u.pathname.match(/\/drama\/detail\/(\d+)/);
        if (detailMatch) return { mediaId: detailMatch[1] };

        const videoMatch = u.pathname.match(/\/drama\/video\/(\d+)/);
        if (videoMatch) {
          const out = { mediaId: videoMatch[1] };
          const epMatch = u.pathname.match(/\/ep-(\d+)\/?$/);
          if (epMatch) out.episodeId = epMatch[1];
          return out;
        }
        return null;
      },
    },
  };
}
