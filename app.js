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

function showResult({ blob, remoteUrl }, topik) {
  showView("done");

  if (remoteUrl) {
    // Server file menolak diambil lewat fetch (CORS), jadi file dibuka di tab baru.
    video.src = remoteUrl;
    video.hidden = false;
    download.href = remoteUrl;
    download.target = "_blank";
    download.rel = "noopener";
    download.removeAttribute("download");
    download.textContent = "Buka file video";
    statusText.textContent =
      "Video selesai. File akan terbuka di tab baru, simpan dari sana.";
    return;
  }

  const isImage = blob.type.startsWith("image/");
  const media = isImage ? image : video;

  objectUrl = URL.createObjectURL(blob);
  media.src = objectUrl;
  media.hidden = false;

  download.href = objectUrl;
  download.download = fileName(topik, blob.type);
  download.removeAttribute("target");
  download.textContent = isImage ? "Unduh gambar" : "Unduh video";

  const size = (blob.size / 1024 / 1024).toLocaleString("id-ID", { maximumFractionDigits: 2 });
  statusText.textContent = `Selesai. ${download.download} (${size} MB) siap diunduh.`;
}

// --- Komunikasi dengan n8n ---

const URL_KEYS = ["videoUrl", "video_url", "downloadUrl", "download_url", "fileUrl", "url"];

function findUrl(data) {
  if (!data || typeof data !== "object") return null;
  for (const key of URL_KEYS) {
    if (typeof data[key] === "string" && /^https?:\/\//i.test(data[key])) return data[key];
  }
  for (const value of Object.values(data)) {
    const found = findUrl(value);
    if (found) return found;
  }
  return null;
}

function httpErrorMessage(status) {
  if (status === 404) {
    return "Webhook tidak ditemukan (404). Aktifkan workflow di n8n dan pastikan node Webhook memakai metode POST.";
  }
  if (status === 401 || status === 403) {
    return `Webhook menolak permintaan (${status}). Periksa pengaturan Authentication pada node Webhook.`;
  }
  if (status === 502 || status === 504 || status === 524) {
    return `Server memutus koneksi sebelum video selesai (${status}). Cek daftar Executions di n8n.`;
  }
  return `n8n membalas error ${status}. Buka menu Executions di n8n untuk melihat node yang gagal.`;
}

async function readResult(response, signal) {
  const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();

  if (type.includes("json")) {
    const data = await response.json().catch(() => {
      throw new AppError("Balasan webhook bukan JSON yang valid.");
    });
    const url = findUrl(data);

    if (!url) {
      if (data && data.message === "Workflow was started") {
        throw new AppError(
          "Webhook langsung membalas sebelum video jadi. Ubah opsi Respond pada node Webhook menjadi Using 'Respond to Webhook' Node.",
        );
      }
      throw new AppError("Workflow selesai, tetapi balasannya tidak berisi file atau URL video.");
    }

    try {
      const file = await fetch(url, { signal });
      if (!file.ok) return { remoteUrl: url };
      return { blob: asMedia(await file.blob()) };
    } catch (error) {
      if (signal.aborted) throw error;
      return { remoteUrl: url };
    }
  }

  if (type.startsWith("text/")) {
    throw new AppError("Webhook membalas teks, bukan file video. Periksa node Respond to Webhook.");
  }

  const blob = await response.blob();
  if (!blob.size) {
    throw new AppError("Webhook membalas kosong. Kirim file video lewat node Respond to Webhook.");
  }
  return { blob: asMedia(blob) };
}

/** n8n kadang mengirim video sebagai application/octet-stream, yang tidak bisa diputar browser. */
function asMedia(blob) {
  if (/^(video|image)\//.test(blob.type)) return blob;
  return new Blob([blob], { type: "video/mp4" });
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
    const response = await fetch(config.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    if (!response.ok) throw new AppError(httpErrorMessage(response.status));
    showResult(await readResult(response, signal), payload.topik);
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
