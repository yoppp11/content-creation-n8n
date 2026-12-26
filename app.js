const config = window.APP_CONFIG;
const $ = (id) => document.getElementById(id);

const form = $("form");
const submitButton = $("submit");
const video = $("video");
const image = $("image");
const download = $("download");
const statusText = $("status");

let controller = null;
let objectUrl = null;

/** Error yang pesannya aman ditampilkan langsung ke pengguna. */
class AppError extends Error {}

// --- Tema ---

const themeToggle = $("theme-toggle");

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  themeToggle.textContent = theme === "dark" ? "Mode terang" : "Mode gelap";
}

applyTheme(document.documentElement.dataset.theme);

themeToggle.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
  try {
    localStorage.setItem("theme", next);
  } catch {
    // Penyimpanan diblokir: tema tetap berganti untuk sesi ini.
  }
});

// --- Tampilan hasil ---

const formatTime = (seconds) =>
  `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

function showView(name) {
  $("result").hidden = false;
  $("view-cancelled").hidden = name !== "cancelled";
  $("view-loading").hidden = name !== "loading";
  $("view-error").hidden = name !== "error";
  $("actions-loading").hidden = name !== "loading";
  $("actions-done").hidden = name !== "done";
  if (name !== "done") {
    video.hidden = true;
    image.hidden = true;
  }
}

function clearResult() {
  video.pause();
  video.removeAttribute("src");
  image.removeAttribute("src");
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
}

function showError(message) {
  $("error-message").textContent = message;
  statusText.textContent = "";
  showView("error");
}

const EXTENSIONS = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function fileName(topik, type) {
  const slug = topik
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 50)
    .replace(/^-+|-+$/g, "");
  return `${slug || "konten"}.${EXTENSIONS[type] || "mp4"}`;
}

function showResult(blob, topik) {
  showView("done");

  const isImage = blob.type.startsWith("image/");
  const media = isImage ? image : video;

  objectUrl = URL.createObjectURL(blob);
  media.src = objectUrl;
  media.hidden = false;

  download.href = objectUrl;
  download.download = fileName(topik, blob.type);
  download.textContent = isImage ? "Unduh gambar" : "Unduh video";

  const size = (blob.size / 1024 / 1024).toLocaleString("id-ID", { maximumFractionDigits: 2 });
  statusText.textContent = `Selesai. ${download.download} (${size} MB) siap diunduh.`;
}

// --- Komunikasi dengan n8n ---

/*
  Video butuh beberapa menit, sementara Railway memutus request yang diam selama 5 menit.
  Karena itu n8n langsung membalas jobId, lalu halaman ini mengecek statusnya berkala.
*/
const POLL_INTERVAL_MS = 10_000;
const MAX_POLL_FAILURES = 6;

function httpErrorMessage(status) {
  if (status === 404) {
    return "Webhook tidak ditemukan (404). Pastikan workflow di n8n sudah dipublish.";
  }
  if (status === 401 || status === 403) {
    return `Webhook menolak permintaan (${status}). Periksa pengaturan Authentication pada node Webhook.`;
  }
  return `n8n membalas error ${status}. Buka menu Executions di n8n untuk melihat node yang gagal.`;
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function startJob(payload, signal) {
  const response = await fetch(config.webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) throw new AppError(httpErrorMessage(response.status));

  const data = await response.json().catch(() => null);
  if (!data?.jobId) throw new AppError("n8n tidak mengirim nomor job. Periksa node Balas Job ID.");
  return data.jobId;
}

/** Satu kali cek: null kalau masih diproses, Blob kalau video sudah jadi. */
async function checkJob(jobId, signal) {
  const url = `${config.statusUrl}?jobId=${encodeURIComponent(jobId)}`;
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok) throw new Error(`Status ${response.status}`);

  if ((response.headers.get("content-type") || "").startsWith("video/")) {
    return response.blob();
  }

  const { status } = await response.json();
  if (status === "processing") return null;
  if (status === "error") {
    throw new AppError("Workflow gagal di salah satu node. Buka menu Executions di n8n.");
  }
  throw new AppError("Job tidak ditemukan di n8n.");
}

async function waitForVideo(jobId, signal) {
  let failures = 0;
  for (;;) {
    await wait(POLL_INTERVAL_MS, signal);
    try {
      const blob = await checkJob(jobId, signal);
      failures = 0;
      if (blob) return blob;
    } catch (error) {
      // Gangguan jaringan sesaat tidak boleh membuang video yang sedang dibuat.
      if (signal.aborted || error instanceof AppError) throw error;
      failures += 1;
      if (failures >= MAX_POLL_FAILURES) {
        throw new AppError("Status video tidak bisa dicek. Cek koneksi dan daftar Executions di n8n.");
      }
    }
  }
}

// --- Form ---

form.addEventListener("change", (event) => {
  if (event.target.name === "durasi") {
    $("timecode").textContent = formatTime(Number(event.target.value));
  }
});

$("cancel").addEventListener("click", () => controller?.abort("cancel"));

window.addEventListener("beforeunload", (event) => {
  if (controller) event.preventDefault();
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (controller) return;

  const { topik, deskripsi } = form.elements;
  topik.value = topik.value.trim();
  deskripsi.value = deskripsi.value.trim();
  if (!form.reportValidity()) return;

  const payload = {
    topik: topik.value,
    deskripsi: deskripsi.value,
    scene: 1,
    durasi: Math.min(Number(new FormData(form).get("durasi")), 5),
  };

  controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(() => controller.abort("timeout"), config.timeoutMinutes * 60_000);

  const startedAt = Date.now();
  $("elapsed").textContent = "00:00";
  const ticker = setInterval(() => {
    $("elapsed").textContent = formatTime(Math.floor((Date.now() - startedAt) / 1000));
  }, 1000);

  clearResult();
  showView("loading");
  statusText.textContent = "Permintaan dikirim ke n8n.";
  submitButton.disabled = true;
  submitButton.textContent = "Sedang membuat video";

  const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
  $("result").scrollIntoView({ behavior, block: "nearest" });

  try {
    const jobId = await startJob(payload, signal);
    statusText.textContent = "n8n menerima permintaan. Status dicek setiap 10 detik.";
    showResult(await waitForVideo(jobId, signal), payload.topik);
  } catch (error) {
    if (signal.reason === "cancel") {
      showView("cancelled");
      statusText.textContent = "";
    } else if (signal.reason === "timeout") {
      showError(
        `Tidak ada balasan setelah ${config.timeoutMinutes} menit. Cek daftar Executions di n8n.`,
      );
    } else if (error instanceof AppError) {
      showError(error.message);
    } else {
      showError(
        "Tidak bisa menerima balasan webhook. Pastikan workflow aktif, koneksi tersambung, dan Allowed Origins (CORS) pada node Webhook mengizinkan situs ini.",
      );
    }
  } finally {
    clearTimeout(timeout);
    clearInterval(ticker);
    controller = null;
    submitButton.disabled = false;
    submitButton.textContent = "Buat video";
    // Hasil berada di bawah form, jadi gulir lagi agar tombol unduh terlihat.
    $("result").scrollIntoView({ behavior, block: "nearest" });
  }
});
