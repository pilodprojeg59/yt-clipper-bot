require('dotenv').config();
const { Telegraf, Markup, session } = require('telegraf');
const ffmpeg = require('fluent-ffmpeg');
const fs = require('fs');
const path = require('path');
const YTDlpWrap = require('yt-dlp-wrap').default;

const ffmpegPath = fs.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : require('ffmpeg-static');
ffmpeg.setFfmpegPath(ffmpegPath);

if (!process.env.BOT_TOKEN) {
  console.error('Error: BOT_TOKEN belum diatur di Environment Variables.');
  process.exit(1);
}

const bot = new Telegraf(process.env.BOT_TOKEN);
bot.use(session());

const TEMP_DIR = path.join(__dirname, 'temp');
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

const YT_DLP_PATH = path.join(__dirname, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const COOKIES_PATH = path.join(__dirname, 'cookies.txt');
let ytDlpWrap;

async function initYtDlp() {
  if (!fs.existsSync(YT_DLP_PATH)) {
    console.log('Mengunduh binary yt-dlp...');
    await YTDlpWrap.downloadFromGithub(YT_DLP_PATH);
    if (process.platform !== 'win32') {
      fs.chmodSync(YT_DLP_PATH, '755');
    }
    console.log('yt-dlp siap.');
  }
  ytDlpWrap = new YTDlpWrap(YT_DLP_PATH);
}

function isValidYouTubeUrl(str) {
  try {
    const url = new URL(str);
    const host = url.hostname.replace(/^www\./, '');
    return ['youtube.com', 'youtu.be', 'm.youtube.com'].includes(host);
  } catch {
    return false;
  }
}

function timeToSeconds(timeStr) {
  const parts = timeStr.trim().split(':').map(Number);
  if (parts.some(isNaN)) return null;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function cleanupFiles(...files) {
  for (const file of files) {
    if (file && fs.existsSync(file)) {
      fs.unlink(file, () => {});
    }
  }
}

async function downloadYouTubeSection(url, startSec, endSec, outputPath) {
  const args = [
    url,
    '--js-runtimes', `node:${process.execPath}`,
    '-f', 'best[height<=720][ext=mp4]/bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best',
    '--ffmpeg-location', ffmpegPath,
    '--download-sections', `*${startSec}-${endSec}`,
    '--merge-output-format', 'mp4',
    '-o', outputPath,
  ];

  if (fs.existsSync(COOKIES_PATH)) {
    args.push('--cookies', COOKIES_PATH);
  }

  await ytDlpWrap.execPromise(args);
}

function extractFrameAsThumbnail(videoPath, outImagePath) {
  return new Promise((resolve, reject) => {
    ffmpeg(videoPath)
      .screenshots({
        timestamps: ['00:00:01'],
        filename: path.basename(outImagePath),
        folder: path.dirname(outImagePath),
        size: '320x?',
      })
      .on('end', () => resolve(outImagePath))
      .on('error', reject);
  });
}

function addTextToThumbnail(inputImagePath, outputImagePath, text) {
  return new Promise((resolve, reject) => {
    const safeText = text.replace(/[:'\\]/g, '').trim();
    ffmpeg(inputImagePath)
      .videoFilters([
        'scale=320:-1',
        `drawtext=text='${safeText}':fontcolor=white:fontsize=24:box=1:boxcolor=black@0.65:boxborderw=8:x=(w-text_w)/2:y=(h-text_h)/2`,
      ])
      .outputOptions(['-q:v 4'])
      .on('end', () => resolve(outputImagePath))
      .on('error', reject)
      .save(outputImagePath);
  });
}

function addTextToVideo(inputVideoPath, outputVideoPath, text) {
  return new Promise((resolve, reject) => {
    const safeText = text.replace(/[:'\\]/g, '').trim();
    ffmpeg(inputVideoPath)
      .videoFilters(
        `drawtext=text='${safeText}':fontcolor=white:fontsize=26:box=1:boxcolor=black@0.55:boxborderw=6:x=(w-text_w)/2:y=h-th-30`
      )
      .outputOptions(['-c:v libx264', '-c:a aac', '-preset ultrafast', '-threads 1'])
      .on('end', () => resolve(outputVideoPath))
      .on('error', reject)
      .save(outputVideoPath);
  });
}

bot.start((ctx) => {
  ctx.reply(
    'Halo! Kirim link YouTube + durasi potongan dengan format:\n\n' +
    '`/yt <URL_YouTube> <mulai> <selesai>`\n\n' +
    'Contoh:\n`/yt https://youtu.be/dQw4w9WgXcQ 00:15 00:45`',
    { parse_mode: 'Markdown' }
  );
});

bot.command('yt', async (ctx) => {
  const args = ctx.message.text.trim().split(/\s+/).slice(1);
  if (args.length < 3) {
    return ctx.reply('Format salah. Gunakan: `/yt <URL_YouTube> <mulai> <selesai>`', {
      parse_mode: 'Markdown',
    });
  }

  const [url, startStr, endStr] = args;
  if (!isValidYouTubeUrl(url)) {
    return ctx.reply('❌ URL harus berasal dari YouTube (`youtube.com` atau `youtu.be`).', {
      parse_mode: 'Markdown',
    });
  }

  const startSec = timeToSeconds(startStr);
  const endSec = timeToSeconds(endStr);
  if (startSec === null || endSec === null || endSec <= startSec) {
    return ctx.reply('❌ Waktu mulai dan selesai tidak valid.');
  }

  const durationSec = endSec - startSec;
  if (durationSec > 120) {
    return ctx.reply('Maksimal durasi potongan adalah 2 menit (120 detik) agar aman di server.');
  }

  ctx.session = {
    url,
    startSec,
    endSec,
    durationSec,
    step: null,
    customThumbPath: null,
    thumbText: null,
    addVideoText: false,
  };

  return ctx.reply(
    `Potongan YouTube **${durationSec} detik** (${startStr} - ${endStr}) siap diproses.\nPilih mode:`,
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('✂️ Download Potongan Saja', 'mode:plain')],
        [Markup.button.callback('🖼️+📝 Thumbnail + Teks', 'mode:thumb_text')],
        [Markup.button.callback('🎬 Thumbnail + Teks di Video', 'mode:thumb_and_video_text')],
      ]),
    }
  );
});

bot.action(/^mode:(.+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  if (!ctx.session?.url) return ctx.reply('Sesi habis. Kirim ulang `/yt`.', { parse_mode: 'Markdown' });

  const mode = ctx.match[1];
  if (mode === 'plain') return executePipeline(ctx);

  ctx.session.addVideoText = mode === 'thumb_and_video_text';
  ctx.session.step = 'await_thumb_source';

  return ctx.reply(
    'Kirim **foto** untuk dijadikan thumbnail, atau klik tombol di bawah untuk mengambil frame otomatis dari video:',
    {
      parse_mode: 'Markdown',
      ...Markup.inlineKeyboard([[Markup.button.callback('🎞️ Pakai Frame Video Otomatis', 'thumb:auto')]]),
    }
  );
});

bot.action('thumb:auto', async (ctx) => {
  await ctx.answerCbQuery();
  if (!ctx.session?.url) return ctx.reply('Sesi habis.');
  ctx.session.customThumbPath = null;
  ctx.session.step = 'await_text';
  return ctx.reply('Sekarang ketik **teks** yang ingin ditampilkan pada thumbnail:');
});

bot.on('photo', async (ctx, next) => {
  if (ctx.session?.step !== 'await_thumb_source') return next();
  try {
    const photos = ctx.message.photo;
    const bestPhoto = photos[photos.length - 1];
    const fileLink = await ctx.telegram.getFileLink(bestPhoto.file_id);
    const res = await fetch(fileLink.href);
    const buffer = Buffer.from(await res.arrayBuffer());

    const thumbPath = path.join(TEMP_DIR, `upload_${ctx.from.id}_${Date.now()}.jpg`);
    fs.writeFileSync(thumbPath, buffer);

    ctx.session.customThumbPath = thumbPath;
    ctx.session.step = 'await_text';
    return ctx.reply('✅ Foto diterima! Sekarang ketik **teks** untuk thumbnail:');
  } catch (err) {
    console.error('Gagal unduh foto:', err);
    return ctx.reply('❌ Gagal memproses foto. Kirim ulang atau pilih frame otomatis.');
  }
});

bot.on('text', async (ctx, next) => {
  if (ctx.session?.step !== 'await_text') return next();
  ctx.session.thumbText = ctx.message.text.trim();
  ctx.session.step = null;
  return executePipeline(ctx);
});

async function executePipeline(ctx) {
  const { url, startSec, endSec, customThumbPath, thumbText, addVideoText } = ctx.session;
  const id = `${ctx.from.id}_${Date.now()}`;

  const rawVideoPath = path.join(TEMP_DIR, `yt_raw_${id}.mp4`);
  const finalVideoPath = path.join(TEMP_DIR, `yt_final_${id}.mp4`);
  const autoFramePath = path.join(TEMP_DIR, `frame_${id}.jpg`);
  const finalThumbPath = path.join(TEMP_DIR, `thumb_${id}.jpg`);

  const statusMsg = await ctx.reply('⏳ Mengunduh potongan video YouTube...');

  try {
    await downloadYouTubeSection(url, startSec, endSec, rawVideoPath);

    let videoToSend = rawVideoPath;
    if (addVideoText && thumbText) {
      await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, null, '🎨 Menambahkan teks ke video & thumbnail...');
      await addTextToVideo(rawVideoPath, finalVideoPath, thumbText);
      videoToSend = finalVideoPath;
    }

    const extraSendOptions = {};
    if (thumbText) {
      let baseThumb = customThumbPath;
      if (!baseThumb) {
        await extractFrameAsThumbnail(videoToSend, autoFramePath);
        baseThumb = autoFramePath;
      }
      await addTextToThumbnail(baseThumb, finalThumbPath, thumbText);
      extraSendOptions.thumbnail = { source: finalThumbPath };
      extraSendOptions.caption = thumbText;
    }

    const sizeMB = fs.statSync(videoToSend).size / (1024 * 1024);
    if (sizeMB > 49) {
      return ctx.reply(`❌ Ukuran file (${sizeMB.toFixed(1)} MB) melebihi batas 50 MB Bot Telegram.`);
    }

    await ctx.replyWithVideo({ source: videoToSend }, extraSendOptions);
  } catch (err) {
    console.error('Error pipeline:', err);
    await ctx.reply('❌ Gagal memproses video. Pastikan link publik dan durasi valid.');
  } finally {
    ctx.deleteMessage(statusMsg.message_id).catch(() => {});
    cleanupFiles(rawVideoPath, finalVideoPath, autoFramePath, finalThumbPath, customThumbPath);
    ctx.session = null;
  }
}

(async () => {
  await initYtDlp();
  bot.launch(() => {
    console.log('Bot YouTube Clipper aktif!');
  });
})();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
