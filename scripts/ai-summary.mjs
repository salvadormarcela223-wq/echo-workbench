// DeepSeek 撰写中文摘要（2026-12-02 用户拍板）：
// 所有新入库情报条目（行业资讯+专业提升，专业文献除外）由 DeepSeek 依据文章正文写 2~3 句中文摘要，
// 替代此前的「原文截取碎片」。存量条目一律不动；仅处理本次新条目（线上 feed.json 中没有的 link）。
// 用法：node scripts/ai-summary.mjs [--dry]     --dry 纯预览：只统计候选、0 token、不写回
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve('.');
const DRY = process.argv.includes('--dry');
const KEY_FILE = process.env.DEEPSEEK_KEY_FILE || 'C:/Users/VOOPOO/Desktop/DeepSeek API.txt';
const BATCH = 8; // 每次调用打包条数（省 token）

let KEY = null;
function loadKey() {
  if (process.env.DEEPSEEK_API_KEY && /^sk-/.test(process.env.DEEPSEEK_API_KEY.trim())) {
    return process.env.DEEPSEEK_API_KEY.trim();
  }
  let raw = '';
  try { raw = fs.readFileSync(KEY_FILE, 'utf-8'); } catch (e) { throw new Error('找不到 DeepSeek key（' + KEY_FILE + '）'); }
  const m = raw.match(/sk-[A-Za-z0-9]{20,}/);
  if (!m) throw new Error('未能从文件提取 sk- 开头的 DeepSeek key');
  return m[0];
}

const SYS = `你是 FMCG 行业编辑。任务：为每篇行业文章撰写中文摘要。
要求（用户 2026-12-02 拍板，逐条照办，不得增删）：
1. 每条摘要 2~3 句、80~160 个汉字；
2. 内容 = 这篇文章讲了什么 + 核心结论或关键数据 + 对行业意味着什么；
3. 只基于给定的文章信息，绝不编造数据、日期、事实；正文里没有的结论不要写；
4. 中文书写，专业平实，不用感叹号、不用营销腔；
5. 严格只输出一个 JSON 对象：{"items":[{"id":序号,"zhSummary":"..."}]}，不要 markdown、不要解释文字。`;

function extractJSON(s) {
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('返回内容未包含 JSON');
  return JSON.parse(m[0]);
}

async function askDeepSeek(userPrompt) {
  const r = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + KEY },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [
        { role: 'system', content: SYS },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.5,
      response_format: { type: 'json_object' },
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!r.ok) { const t = await r.text(); throw new Error('DeepSeek HTTP ' + r.status + ' ' + t.slice(0, 200)); }
  const j = await r.json();
  const c = j?.choices?.[0]?.message?.content;
  if (!c) throw new Error('DeepSeek 返回结构异常');
  return c;
}

function itemText(it) {
  const body = (it.body || '').trim();
  if (body.length > 80) return body.slice(0, 1500);
  const s = (it.summary || '').trim();
  return s && s !== it.title ? s.slice(0, 600) : '';
}

async function main() {
  KEY = loadKey();
  const draftPath = path.join(ROOT, 'data/feed-draft.json');
  const livePath = path.join(ROOT, 'data/feed.json');
  const draft = JSON.parse(fs.readFileSync(draftPath, 'utf-8').replace(/^\uFEFF/, ''));
  const liveLinks = new Set();
  try {
    const live = JSON.parse(fs.readFileSync(livePath, 'utf-8').replace(/^\uFEFF/, ''));
    for (const x of [...(live.news || []), ...(live.insights || [])]) if (x.link) liveLinks.add(x.link);
  } catch (e) { /* 线上文件读不到时按全量新条目处理 */ }

  // 候选 = 新条目（线上没有）+ 非文献 + 阀门放行。文献走精读/题录路径，绝不掺和。
  const cands = [];
  for (const grp of ['news', 'insights']) {
    (draft[grp] || []).forEach((it, idx) => {
      if (!it || it.lit) return;
      if (!it.link || liveLinks.has(it.link)) return;
      if (it.valve !== 'pass') return;
      cands.push({ grp, idx, it });
    });
  }
  console.log(`[ai-summary] 新情报条目候选：${cands.length} 条${DRY ? '（--dry 预览，0 token，不写回）' : ''}`);
  if (DRY) {
    cands.slice(0, 5).forEach((c) => console.log('  [预览]', c.grp, '|', String(c.it.title || '').slice(0, 40)));
    console.log('[ai-summary] --dry 完成，未调用 DeepSeek、未写回');
    return;
  }
  if (!cands.length) { console.log('[ai-summary] 无新条目，跳过'); return; }

  let ok = 0, fail = 0;
  for (let i = 0; i < cands.length; i += BATCH) {
    const batch = cands.slice(i, i + BATCH);
    const list = batch.map((c, k) => {
      const it = c.it;
      const txt = itemText(it) || '（未抓到正文，仅按标题判断）';
      return `【${k}】标题：${it.title}\n来源：${it.source || ''}\n正文：${txt}`;
    }).join('\n\n');
    const prompt = `为以下 ${batch.length} 篇文章各写一条中文摘要（按系统要求）：\n\n${list}`;
    let done = false;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      try {
        const out = extractJSON(await askDeepSeek(prompt));
        const byId = new Map((out.items || []).map((r) => [Number(r.id), String(r.zhSummary || '').trim()]));
        batch.forEach((c, k) => {
          const s = byId.get(k);
          if (s && s.length >= 20) { c.it.zhSummary = s.slice(0, 220); ok++; }
          else { fail++; console.log(`  ! ${String(c.it.title || '').slice(0, 30)} 摘要缺失或过短`); }
        });
        done = true;
      } catch (e) {
        if (attempt === 1) { fail += batch.length; console.log('  ✗ 批次失败(重试后): ' + e.message); }
        else await new Promise((r) => setTimeout(r, 3000));
      }
    }
    console.log(`  批次 ${Math.floor(i / BATCH) + 1}/${Math.ceil(cands.length / BATCH)} 完成`);
  }

  // 原子写回草稿
  const tmp = draftPath + '.tmp';
  draft.updatedAt = new Date().toISOString();
  fs.writeFileSync(tmp, JSON.stringify(draft, null, 2), 'utf-8');
  fs.renameSync(tmp, draftPath);
  console.log(`[ai-summary] 完成：成功 ${ok} / 失败 ${fail}（失败条目保留原摘要，不影响发布）`);
}

main().catch((e) => { console.error('[ai-summary] 致命错误:', e.message); process.exit(1); });
