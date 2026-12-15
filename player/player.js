const pollInterval = 4000;
const seekMillisecondsPerRadian = -30000 / (2 * Math.PI);
const keyboardStep = 5000;
const stylusDragSlop = 6;
const stylusSkipDistance = 34;
const stylusTouchSkipDistance = 24;
const albumHistoryLimit = 10;
const albumWheelThreshold = 28;
const albumWheelIdleTime = 105;
const albumDragSlop = 4;
const albumHistoryKey = "music-app.recent-albums";
const searchHistoryKey = "music-app.recent-searches";
const spotifyHome = "https://open.spotify.com/";
const byId = (id) => document.getElementById(id);

const deck = byId("turntable");
const record = byId("record");
const vinyl = byId("vinyl");
const stylus = byId("stylus");
const localOutput = byId("local-output");
const cover = byId("cover");
const albumStack = byId("album-stack");
const stackLayers = [byId("cover-middle"), byId("cover-back")];
const albumGallery = byId("album-gallery");
const albumDeck = byId("album-history");
const albumTemplate = byId("album-card");
const albumTitle = byId("album-card-title");
const albumArtist = byId("album-card-artist");
const albumStatus = byId("album-status");
const errorMessage = byId("error");
const scrubber = byId("seek-scrubber");
const seekProgress = byId("seek-progress");
const seekElapsed = byId("seek-elapsed");
const seekDuration = byId("seek-duration");
const recordTimes = byId("record-times");
const openSearch = byId("open-search");
const searchDialog = byId("song-search");
const searchForm = byId("search-form");
const searchQuery = byId("search-query");
const searchStatus = byId("search-status");
const searchResults = byId("search-results");
const resultTemplate = byId("search-result");
const recentSearches = byId("recent-searches");
const searchHistoryList = byId("search-history");

let playback = { connected: false };
let browserAudio = null;
let spotifySdk = null;
let reportedAt = performance.now();
let refreshTimer;
let requestVersion = 0;
let changingPlayback = false;
let pendingTransport = null;
let stylusDrag = null;
let stylusDragged = false;
let drag = null;
let recordRotation = 0;
let scrubberUpdateTimer;
let pendingSeekOffset = null;
let showRemaining = false;
let trackTimesOpen = false;
let keyboardSeeking = false;
let searchVersion = 0;
let albumHistory = readStoredList(albumHistoryKey).filter(hasTrackTitle).slice(0, albumHistoryLimit);
let searchHistory = readStoredList(searchHistoryKey).filter((text) => typeof text === "string");
let galleryAlbums = [];
let frontAlbum = 0;
let movingAlbum = null;
let pendingAlbumTurn = 0;
let albumWheelGesture = null;
let albumDrag = null;
let albumDragMoved = false;

function readStoredList(key, fallback = []) {
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    return Array.isArray(stored) ? stored : fallback;
  } catch {
    return fallback;
  }
}

function saveStoredList(key, items) {
  try {
    localStorage.setItem(key, JSON.stringify(items));
  } catch {
    // The history still works in memory if browser storage is unavailable.
  }
}

function hasTrackTitle(track) {
  return typeof track?.key === "string" && typeof track.title === "string" && Boolean(track.key && track.title);
}

function showError(message) {
  errorMessage.textContent = message;
  errorMessage.hidden = !message;
}

function setArtwork(image, url) {
  const source = typeof url === "string" && url.startsWith("https://") ? url : "";
  if (source === (image.getAttribute("src") || "")) return;
  if (!source) {
    image.removeAttribute("src");
    image.hidden = true;
    return;
  }
  image.onerror = () => { image.hidden = true; };
  image.src = source;
  image.hidden = false;
}

function rememberAlbum(track) {
  if (!hasTrackTitle(track)) return;
  const stored = readStoredList(albumHistoryKey, albumHistory).filter(hasTrackTitle);
  if (stored[0]?.key === track.key) {
    albumHistory = stored.slice(0, albumHistoryLimit);
    return;
  }
  const { key, title, artist, cover, link, duration } = track;
  albumHistory = [{ key, title, artist, cover, link, duration }, ...stored.filter((item) => item.key !== key)]
    .slice(0, albumHistoryLimit);
  saveStoredList(albumHistoryKey, albumHistory);
}

function renderTrackDetails() {
  const track = playback.item || albumHistory[0];
  byId("title").textContent = track?.title || (playback.connected ? "No track selected" : "Ready to listen");
  const artist = byId("artist");
  artist.textContent = track?.artist || "";
  artist.hidden = !track?.artist;
  albumStack.hidden = !track;
  setArtwork(cover, track?.cover);

  const previousCovers = albumHistory.filter((item) => item.key !== track?.key);
  stackLayers.forEach((layer, index) => {
    layer.parentElement.hidden = !previousCovers[index];
    setArtwork(layer, previousCovers[index]?.cover);
  });
}

function render(state) {
  if (state.item?.key !== playback.item?.key) rememberAlbum(state.item);
  playback = state;
  reportedAt = performance.now();
  const { connected, item } = playback;
  if (!item?.duration) trackTimesOpen = false;

  byId("connect").hidden = connected;
  openSearch.hidden = !connected;
  if (connected) {
    if (!browserAudio) connectBrowserAudio();
  } else {
    stopBrowserAudio();
    if (searchDialog.open) searchDialog.close();
  }

  renderTransport();
  renderTrackDetails();
  updateControls();
}

function renderTransport() {
  const playingHere = pendingTransport?.playing ?? Boolean(playback.playing && playback.isLocal && browserAudio?.deviceId);
  deck.classList.toggle("is-playing", playingHere);
  stylus.setAttribute("aria-label", playingHere ? "Pause with stylus" : "Play with stylus");
}

function currentPosition() {
  const position = pendingTransport ?? playback;
  const elapsed = position.playing ? performance.now() - (pendingTransport?.at ?? reportedAt) : 0;
  return (position.progress || 0) + elapsed;
}

function previewPosition(duration) {
  const offset = drag ? drag.angle * seekMillisecondsPerRadian : (pendingSeekOffset ?? 0);
  return Math.max(0, Math.min(duration, currentPosition() + offset));
}

function formatTime(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function updateScrubber() {
  const duration = playback.item?.duration;
  if (!duration || !(drag || keyboardSeeking || trackTimesOpen)) {
    if (!scrubber.hidden) {
      scrubber.hidden = true;
      clearInterval(scrubberUpdateTimer);
    }
    return;
  }
  if (scrubber.hidden) {
    scrubber.hidden = false;
    scrubberUpdateTimer = setInterval(updateScrubber, 250);
  }
  const position = previewPosition(duration);
  seekProgress.max = duration;
  seekProgress.value = position;
  seekElapsed.textContent = formatTime(position);
  seekDuration.textContent = showRemaining ? `−${formatTime(duration - position)}` : formatTime(duration);
}

function setTrackTimesOpen(open) {
  trackTimesOpen = open;
  recordTimes.setAttribute("aria-expanded", String(open));
  updateScrubber();
}

function dismissTrackTimes(event) {
  if (trackTimesOpen && !scrubber.contains(event.target) && !recordTimes.contains(event.target)) {
    setTrackTimesOpen(false);
  }
}

function updateControls() {
  const audioReady = Boolean(browserAudio?.deviceId);
  const audioError = browserAudio?.error;
  const canSeekHere = audioReady && playback.canSeek;
  stylus.disabled = !audioReady || changingPlayback || Boolean(drag)
    || !(playback.canToggle || playback.previous || playback.next);
  localOutput.hidden = !playback.connected || (audioReady && (playback.isLocal || !playback.item));
  localOutput.textContent = audioError ? "Retry browser audio" : audioReady ? "Play here" : "Connecting audio…";
  localOutput.disabled = changingPlayback || Boolean(drag) || (!audioReady && !audioError);
  record.tabIndex = canSeekHere ? 0 : -1;
  record.setAttribute("aria-disabled", String(!canSeekHere || changingPlayback));

  const duration = playback.item?.duration || 0;
  recordTimes.disabled = !duration;
  recordTimes.setAttribute("aria-expanded", String(trackTimesOpen));
  const position = previewPosition(duration);
  record.setAttribute("aria-valuemax", String(Math.floor(duration / 1000)));
  record.setAttribute("aria-valuenow", String(Math.floor(position / 1000)));
  record.setAttribute("aria-valuetext", formatTime(position));
  updateScrubber();
}

async function request(path, options) {
  // Vercel requests share the encrypted cookie across tabs, including a rotated refresh token.
  if (location.protocol === "https:" && navigator.locks) {
    return navigator.locks.request("record-player-spotify", () => fetchPlayerResponse(path, options));
  }
  return fetchPlayerResponse(path, options);
}

async function fetchPlayerResponse(path, options) {
  const response = await fetch(path, options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || "Spotify is unavailable.");
    error.disconnected = result.connected === false;
    error.retryAfter = Number(result.retryAfter) || 0;
    throw error;
  }
  return result;
}

function loadSpotifySdk() {
  if (window.Spotify?.Player) return Promise.resolve(window.Spotify);
  if (!spotifySdk) {
    spotifySdk = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      const timer = setTimeout(() => fail(), 12000);
      function fail() {
        clearTimeout(timer);
        script.remove();
        spotifySdk = null;
        reject(new Error("Spotify’s browser player couldn’t load."));
      }
      window.onSpotifyWebPlaybackSDKReady = () => {
        clearTimeout(timer);
        resolve(window.Spotify);
      };
      script.src = "https://sdk.scdn.co/spotify-player.js";
      script.onerror = fail;
      document.head.append(script);
    });
  }
  return spotifySdk;
}

function stopBrowserAudio() {
  const audio = browserAudio;
  browserAudio = null;
  clearTimeout(audio?.timer);
  audio?.player?.disconnect();
}

async function connectBrowserAudio() {
  const audio = { player: null, deviceId: null, error: "", timer: null };
  browserAudio = audio;
  const fail = (message) => {
    if (browserAudio !== audio) return;
    clearTimeout(audio.timer);
    audio.deviceId = null;
    audio.error = message;
    errorMessage.dataset.source = "audio";
    showError(message);
    renderTransport();
    updateControls();
  };
  try {
    if (!window.isSecureContext) throw new Error("Open the HTTPS version of the player to use browser audio.");
    const sdk = await loadSpotifySdk();
    if (browserAudio !== audio) return;
    const player = new sdk.Player({
      name: "Record Player · Browser",
      getOAuthToken: async (sendToken) => {
        try {
          const state = await request("/api/browser-token", { method: "POST" });
          if (browserAudio !== audio) return;
          if (state.connected && state.accessToken) {
            sendToken(state.accessToken);
          } else {
            render({ connected: false });
          }
        } catch (error) {
          if (browserAudio !== audio) return;
          if (error.disconnected) render({ connected: false });
          else fail(error.message);
        }
      },
    });
    audio.player = player;
    player.addListener("ready", ({ device_id }) => {
      if (browserAudio !== audio) return;
      clearTimeout(audio.timer);
      audio.deviceId = device_id;
      audio.error = "";
      if (errorMessage.dataset.source === "audio") showError("");
      updateControls();
      if (!changingPlayback) {
        clearTimeout(refreshTimer);
        syncPlayback();
      }
    });
    player.addListener("player_state_changed", (state) => {
      if (browserAudio !== audio || changingPlayback || !playback.isLocal) return;
      if (!state) {
        render({ ...playback, isLocal: false });
        clearTimeout(refreshTimer);
        syncPlayback();
      } else if (state.track_window?.current_track?.uri === playback.item?.key) {
        render({ ...playback, playing: !state.paused, progress: state.position });
      }
    });
    player.addListener("not_ready", () => fail("Browser audio disconnected. Tap to retry."));
    player.addListener("initialization_error", () => fail("This browser couldn’t initialize Spotify audio."));
    player.addListener("authentication_error", () => {
      if (browserAudio !== audio) return;
      render({ connected: false });
      showError("Reconnect Spotify to enable browser audio.");
    });
    player.addListener("account_error", () => fail("Browser audio requires Spotify Premium."));
    player.addListener("autoplay_failed", () => {
      if (browserAudio !== audio) return;
      errorMessage.dataset.source = "audio";
      showError("Tap the tonearm to let this browser play audio.");
    });
    player.addListener("playback_error", () => {
      if (browserAudio !== audio) return;
      errorMessage.dataset.source = "audio";
      showError("Spotify couldn’t play that track in this browser.");
    });
    audio.timer = setTimeout(() => fail("Spotify audio took too long to connect. Tap to retry."), 12000);
    if (!await player.connect()) fail("Spotify audio couldn’t connect. Tap to retry.");
  } catch (error) {
    fail(error.message);
  }
}

async function syncPlayback() {
  const version = ++requestVersion;
  let delay = pollInterval;
  try {
    const query = browserAudio?.deviceId ? `?${new URLSearchParams({ device: browserAudio.deviceId })}` : "";
    const state = await request(`/api/playback${query}`);
    if (version !== requestVersion) return;
    render(state);
    if (state.connected && errorMessage.dataset.source === "poll") showError("");
    if (!state.connected) return;
  } catch (error) {
    if (version !== requestVersion) return;
    if (error.disconnected) render({ connected: false });
    errorMessage.dataset.source = "poll";
    showError(error.message);
    if (error.disconnected) return;
    delay = Math.max(delay, error.retryAfter * 1000 || 0);
  }
  refreshTimer = setTimeout(syncPlayback, delay);
}

async function changePlayback(path, nextState, reportError = showError) {
  const audio = browserAudio;
  if (!audio?.deviceId) {
    reportError(audio?.error || "Browser audio is still connecting. Try again in a moment.");
    return false;
  }
  const url = new URL(path, location.origin);
  url.searchParams.set("device", audio.deviceId);
  changingPlayback = true;
  requestVersion += 1;
  clearTimeout(refreshTimer);
  updateControls();
  let delay = 1000;
  try {
    if (url.pathname !== "/api/pause") await audio.player.activateElement();
    const state = await request(`${url.pathname}${url.search}`, { method: "POST" });
    if (!state.connected) {
      render(state);
      reportError("Connect Spotify again to continue.");
      return false;
    }
    showError("");
    const updated = nextState(state);
    render({ ...updated, isLocal: state.isLocal ?? updated.isLocal, device: state.device ?? updated.device });
    return true;
  } catch (error) {
    if (error.disconnected) render({ connected: false });
    errorMessage.dataset.source = "control";
    reportError(error.message);
    delay = Math.max(delay, error.retryAfter * 1000 || 0);
    return false;
  } finally {
    changingPlayback = false;
    updateControls();
    if (playback.connected) refreshTimer = setTimeout(syncPlayback, delay);
  }
}

async function togglePlayback() {
  if (!playback.canToggle || changingPlayback || drag || stylusDrag) return;
  const playing = !(playback.playing && playback.isLocal);
  pendingTransport = { playing, progress: currentPosition(), at: performance.now() };
  renderTransport();
  try {
    await changePlayback(playing ? "/api/play" : "/api/pause", () => {
      const progress = currentPosition();
      pendingTransport = null;
      return { ...playback, progress, playing };
    });
  } finally {
    if (pendingTransport) {
      pendingTransport = null;
      renderTransport();
      updateControls();
    }
  }
}

function skipTrack(direction) {
  if (!playback[direction] || changingPlayback || drag || stylusDrag) return;
  changePlayback(`/api/${direction}`, (state) => state);
}

function startStylusDrag(event) {
  if (!event.isPrimary || event.button !== 0) return;
  stylusDragged = false;
  if (stylus.disabled || !(playback.previous || playback.next)) return;
  stylusDrag = { id: event.pointerId, x: event.clientX, y: event.clientY };
  stylus.setPointerCapture(event.pointerId);
}

function moveStylusDrag(event) {
  if (event.pointerId !== stylusDrag?.id) return;
  const x = event.clientX - stylusDrag.x;
  const y = event.clientY - stylusDrag.y;
  stylusDragged ||= Math.hypot(x, y) > stylusDragSlop;
  if (!stylusDragged) return;

  const travel = stylus.offsetHeight * 0.7;
  const angle = Math.atan2(-x, travel) * 180 / Math.PI;
  stylus.classList.add("is-dragging");
  stylus.style.setProperty("--stylus-drag-angle", `${Math.max(-45, Math.min(45, angle))}deg`);
}

function finishStylusDrag(event) {
  if (event.pointerId !== stylusDrag?.id) return;
  const x = event.clientX - stylusDrag.x;
  const y = event.clientY - stylusDrag.y;
  stylusDrag = null;
  stylus.classList.remove("is-dragging");
  stylus.style.removeProperty("--stylus-drag-angle");
  if (event.type !== "pointerup") return;

  stylusDragged ||= Math.hypot(x, y) > stylusDragSlop;
  const skipDistance = event.pointerType === "touch" ? stylusTouchSkipDistance : stylusSkipDistance;
  if (Math.abs(x) >= skipDistance && Math.abs(x) > Math.abs(y)) {
    skipTrack(x < 0 ? "previous" : "next");
  }
}

function switchLocalOutput() {
  if (changingPlayback || drag) return;
  if (browserAudio?.error) {
    stopBrowserAudio();
    showError("");
    connectBrowserAudio();
    updateControls();
  } else {
    togglePlayback();
  }
}

async function seekRecord(offset, track) {
  if (!playback.canSeek || changingPlayback || track !== playback.item?.key || !offset) return;

  pendingSeekOffset = Math.round(offset);
  const query = new URLSearchParams({ offset_ms: pendingSeekOffset, track });
  await changePlayback(`/api/seek?${query}`, ({ progress }) => {
    pendingSeekOffset = null;
    return { ...playback, progress };
  });
  pendingSeekOffset = null;
  updateControls();
}

function pointerAngle(event, center) {
  const x = event.clientX - center.x;
  const y = event.clientY - center.y;
  return Math.hypot(x, y) < center.deadZone ? null : Math.atan2(y, x);
}

function startTurning(event) {
  if (!browserAudio?.deviceId || !playback.canSeek || changingPlayback || drag || stylusDrag
    || !event.isPrimary || event.button !== 0) return;
  const bounds = record.getBoundingClientRect();
  const center = {
    x: bounds.left + bounds.width / 2,
    y: bounds.top + bounds.height / 2,
    deadZone: bounds.width * 0.12,
  };
  const angle = pointerAngle(event, center);
  if (angle === null) return;

  drag = { id: event.pointerId, center, previousAngle: angle, angle: 0, track: playback.item.key };
  record.setPointerCapture(event.pointerId);
  record.classList.add("is-dragging");
  updateControls();
}

function turnRecord(event) {
  if (event.pointerId !== drag?.id) return;
  const angle = pointerAngle(event, drag.center);
  if (angle !== null && drag.previousAngle !== null) {
    const difference = angle - drag.previousAngle;
    drag.angle += Math.atan2(Math.sin(difference), Math.cos(difference));
    vinyl.style.rotate = `${recordRotation + drag.angle}rad`;
  }
  drag.previousAngle = angle;
  updateControls();
}

function stopTurning(event) {
  if (event.pointerId !== drag?.id) return;
  const { angle, track } = drag;
  const offset = Math.round(angle * seekMillisecondsPerRadian);
  drag = null;
  record.classList.remove("is-dragging");

  if (event.type === "pointerup" && Math.abs(offset) >= 150) {
    recordRotation = (recordRotation + angle) % (2 * Math.PI);
    seekRecord(offset, track);
  }
  vinyl.style.rotate = `${recordRotation}rad`;
  updateControls();
}

async function seekWithKeyboard(event) {
  if (!browserAudio?.deviceId || !playback.canSeek || drag) return;
  const duration = playback.item.duration;
  const offsets = {
    ArrowLeft: -keyboardStep,
    ArrowRight: keyboardStep,
    ArrowDown: -keyboardStep,
    ArrowUp: keyboardStep,
    Home: -duration,
    End: duration,
  };
  if (!Object.hasOwn(offsets, event.key)) return;
  event.preventDefault();
  if (event.repeat || changingPlayback) return;
  keyboardSeeking = true;
  await seekRecord(offsets[event.key], playback.item.key);
  keyboardSeeking = false;
  updateScrubber();
}

function setSearchStatus(message) {
  searchStatus.textContent = message;
  searchStatus.hidden = !message;
}

function updateSearchViewport() {
  if (!searchDialog.open) return;
  const viewport = window.visualViewport;
  if (viewport?.scale === 1 && viewport.height < window.innerHeight) {
    searchDialog.style.setProperty("--search-viewport-height", `${viewport.height}px`);
  } else {
    searchDialog.style.removeProperty("--search-viewport-height");
  }
}

function renderRecentSearches() {
  searchHistoryList.replaceChildren();
  for (const text of searchHistory) {
    const entry = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = text;
    button.addEventListener("click", () => {
      searchQuery.value = text;
      searchForm.requestSubmit();
    });
    entry.append(button);
    searchHistoryList.append(entry);
  }
  recentSearches.hidden = !searchHistory.length;
}

function clearSearchResults() {
  searchVersion += 1;
  searchResults.replaceChildren();
  setSearchStatus("");
  if (searchQuery.value.trim()) recentSearches.hidden = true;
  else renderRecentSearches();
}

function rememberSearch(text) {
  const stored = readStoredList(searchHistoryKey, searchHistory);
  const normalized = text.toLocaleLowerCase();
  searchHistory = [text, ...stored.filter((query) => typeof query === "string" && query.toLocaleLowerCase() !== normalized)];
  saveStoredList(searchHistoryKey, searchHistory);
}

function renderAlbumDeck() {
  const count = galleryAlbums.length;
  for (const [index, layer] of Array.from(albumDeck.children).entries()) {
    layer.dataset.depth = String((index - frontAlbum + count) % count);
  }
  const track = galleryAlbums[frontAlbum];
  albumTitle.textContent = track.title;
  albumArtist.textContent = track.artist || "";
  albumDeck.setAttribute("aria-label", `Play ${track.title}`);
  if (typeof track.link === "string" && track.link.startsWith(spotifyHome)) albumTitle.href = track.link;
  else albumTitle.removeAttribute("href");
}

function openAlbumGallery() {
  if (!albumHistory.length) return;
  galleryAlbums = albumHistory.slice();
  frontAlbum = 0;
  setAlbumStatus("");
  const cards = galleryAlbums.map((track) => {
    const card = albumTemplate.content.cloneNode(true);
    setArtwork(card.querySelector("img"), track.cover);
    return card;
  });
  albumDeck.replaceChildren(...cards);
  renderAlbumDeck();
  albumGallery.showModal();
}

function advanceAlbumDeck(dragRelease = null) {
  const count = galleryAlbums.length;
  if (!albumGallery.open || count < 2 || movingAlbum || albumDrag || !pendingAlbumTurn) return;

  const animate = !matchMedia("(prefers-reduced-motion: reduce)").matches;
  const direction = pendingAlbumTurn;
  pendingAlbumTurn = 0;
  const next = (frontAlbum + direction + count) % count;
  if (animate) {
    const tuckFront = direction > 0 || dragRelease !== null;
    movingAlbum = albumDeck.children[tuckFront ? frontAlbum : next];
    if (dragRelease) {
      movingAlbum.style.setProperty("--cover-tuck-start", dragRelease.transform);
      movingAlbum.style.setProperty("--cover-tuck-exit", `translate(-8%, ${dragRelease.exitY}px) rotate(-8deg) scale(.96)`);
    } else if (!tuckFront) {
      const style = getComputedStyle(movingAlbum);
      movingAlbum.style.setProperty("--cover-start", style.getPropertyValue("--cover-transform"));
      movingAlbum.style.setProperty("--cover-start-opacity", style.getPropertyValue("--cover-opacity"));
    }
    movingAlbum.classList.add(tuckFront ? "is-tucking" : "is-lifting");
  }
  frontAlbum = next;
  renderAlbumDeck();
}

function queueAlbumTurn(direction, dragRelease = null) {
  if (!albumGallery.open || galleryAlbums.length < 2 || changingPlayback || albumDrag) return;
  pendingAlbumTurn = direction;
  advanceAlbumDeck(dragRelease);
}

function finishAlbumMotion() {
  if (!movingAlbum) return;
  movingAlbum.classList.remove("is-tucking", "is-lifting", "is-returning");
  movingAlbum.style.removeProperty("--cover-tuck-start");
  movingAlbum.style.removeProperty("--cover-tuck-exit");
  movingAlbum = null;
}

function turnAlbumWithWheel(event) {
  if (!albumGallery.open || galleryAlbums.length < 2 || event.ctrlKey || !event.deltaY ||
      Math.abs(event.deltaY) < 0.65 * Math.abs(event.deltaX)) return;
  event.preventDefault();
  if (albumDrag || changingPlayback) return;

  const unit = [1, 32, albumDeck.clientHeight][event.deltaMode] || 1;
  const delta = event.deltaY * unit;
  const direction = Math.sign(delta);
  const magnitude = Math.abs(delta);
  const now = performance.now();
  const previous = albumWheelGesture;
  const afterPause = !previous || now - previous.lastAt >= albumWheelIdleTime;
  const changedDirection = previous && direction !== previous.direction;
  const newFlick = previous?.turned && now - previous.turnedAt >= 145
    && previous.lastMagnitude <= Math.max(4, previous.peak * 0.26)
    && magnitude >= Math.max(12, previous.lastMagnitude * 2.5, previous.peak * 0.38);

  // A fresh flick can arrive before the momentum from the previous one has stopped.
  if (afterPause || (changedDirection && (!previous.turned || magnitude >= 12)) || newFlick) {
    albumWheelGesture = { direction, distance: 0, peak: 0, turned: false };
  }
  const gesture = albumWheelGesture;
  gesture.lastAt = now;
  if (direction !== gesture.direction) return;
  gesture.lastMagnitude = magnitude;
  gesture.peak = Math.max(gesture.peak, magnitude);
  if (gesture.turned) return;
  gesture.distance += magnitude;
  if (gesture.distance < albumWheelThreshold) return;
  gesture.turned = true;
  gesture.turnedAt = now;
  queueAlbumTurn(direction);
}

function startAlbumDrag(event) {
  if (!event.isPrimary || event.button !== 0 || albumDrag) return;
  albumDragMoved = false;
  if (movingAlbum || changingPlayback) return;
  albumDrag = {
    id: event.pointerId, x: event.clientX, y: event.clientY,
    width: albumDeck.clientWidth, height: albumDeck.clientHeight,
    horizontal: 0, vertical: 0, preview: null, frame: null,
  };
  albumDeck.setPointerCapture(event.pointerId);
}

function withDragResistance(distance, limit) {
  const magnitude = Math.abs(distance);
  const excess = Math.max(0, magnitude - limit);
  return Math.sign(distance) * (Math.min(magnitude, limit) + excess * limit / (limit + excess));
}

function paintAlbumDrag() {
  const current = albumDrag;
  current.frame = null;
  const x = withDragResistance(current.horizontal, current.width * 0.14);
  const y = withDragResistance(current.vertical, current.height * 0.27);
  const tilt = x / current.width * 12;
  const transform = `translate3d(${x}px, ${y}px, 0) rotate(${tilt}deg)`;
  current.preview = { transform, y };
  albumDeck.style.setProperty("--album-drag-transform", transform);
  albumDeck.classList.add("is-dragging");
}

function moveAlbumDrag(event) {
  if (event.pointerId !== albumDrag?.id) return;
  albumDrag.vertical = event.clientY - albumDrag.y;
  albumDrag.horizontal = event.clientX - albumDrag.x;
  if (Math.hypot(albumDrag.horizontal, albumDrag.vertical) >= albumDragSlop) albumDragMoved = true;
  if (galleryAlbums.length > 1 && albumDragMoved && albumDrag.frame === null) {
    albumDrag.frame = requestAnimationFrame(paintAlbumDrag);
  }
}

function clearAlbumDrag() {
  if (albumDrag && albumDrag.frame !== null) cancelAnimationFrame(albumDrag.frame);
  albumDrag = null;
  albumDeck.classList.remove("is-dragging");
  albumDeck.style.removeProperty("--album-drag-transform");
}

function finishAlbumDrag(event) {
  if (event.pointerId !== albumDrag?.id) return;
  const { height, preview } = albumDrag;
  const vertical = event.clientY - albumDrag.y;
  const horizontal = event.clientX - albumDrag.x;
  const threshold = Math.max(34, Math.min(54, height * 0.13));
  clearAlbumDrag();
  if (event.type === "pointerup" && Math.hypot(horizontal, vertical) >= albumDragSlop) albumDragMoved = true;
  if (event.type === "pointerup" && Math.abs(vertical) >= threshold && Math.abs(vertical) > Math.abs(horizontal)) {
    const exitY = Math.sign(vertical) * Math.max(height * 0.29, Math.abs(preview?.y || 0) + height * 0.06);
    queueAlbumTurn(-Math.sign(vertical), { transform: preview?.transform || "none", exitY });
  } else if (preview && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    movingAlbum = albumDeck.children[frontAlbum];
    movingAlbum.style.setProperty("--cover-tuck-start", preview.transform);
    movingAlbum.classList.add("is-returning");
  }
}

function setAlbumStatus(message) {
  albumStatus.textContent = message;
  albumStatus.hidden = !message;
}

async function playTrack(track, reportError) {
  const key = track.id || track.key || "";
  const id = /^(?:spotify:track:)?([A-Za-z0-9]{22})$/.exec(key)?.[1]
    || /^https:\/\/open\.spotify\.com\/track\/([A-Za-z0-9]{22})(?:[/?#]|$)/.exec(track.link || "")?.[1];
  if (!id) {
    reportError("This track is unavailable for Spotify playback.");
    return false;
  }
  const query = new URLSearchParams({ track: id });
  return changePlayback(
    `/api/play?${query}`,
    (state) => state,
    reportError,
  );
}

async function playFrontAlbum(event) {
  const wasDrag = albumDragMoved && event.detail !== 0;
  albumDragMoved = false;
  if (wasDrag || movingAlbum || changingPlayback || drag) return;

  const track = galleryAlbums[frontAlbum];
  albumDeck.disabled = true;
  setAlbumStatus(`Starting ${track.title}…`);
  const started = await playTrack(track, (message) => albumGallery.open ? setAlbumStatus(message) : showError(message));
  albumDeck.disabled = false;
  if (started && albumGallery.open) albumGallery.close();
}

async function playSearchResult(track, button) {
  if (changingPlayback || drag) return;

  button.disabled = true;
  setSearchStatus(`Starting ${track.title}…`);
  const started = await playTrack(track, (message) => searchDialog.open ? setSearchStatus(message) : showError(message));
  button.disabled = false;
  if (started) {
    setSearchStatus("");
    searchDialog.close();
  }
}

function renderSearchResults(tracks) {
  for (const track of tracks) {
    const result = resultTemplate.content.cloneNode(true);
    const play = result.querySelector(".search-result-play");
    const image = result.querySelector("img");
    const link = result.querySelector(".search-result-link");
    const description = track.artist ? `${track.title} by ${track.artist}` : track.title;
    result.querySelector(".result-title").textContent = track.title;
    result.querySelector(".result-artist").textContent = track.artist;
    play.setAttribute("aria-label", `Play ${description}`);
    play.disabled = !track.playable;
    play.addEventListener("click", () => playSearchResult(track, play));
    setArtwork(image, track.cover);
    link.href = track.link?.startsWith(spotifyHome) ? track.link : `${spotifyHome}track/${track.id}`;
    link.setAttribute("aria-label", `Open ${description} in Spotify`);
    link.hidden = false;
    searchResults.append(result);
  }
}

async function searchSongs(event) {
  event.preventDefault();
  const text = searchQuery.value.trim();
  clearSearchResults();
  const version = searchVersion;
  if (!text) {
    setSearchStatus("Enter a song or artist.");
    return;
  }
  rememberSearch(text);
  setSearchStatus("Searching Spotify…");
  try {
    const query = new URLSearchParams({ q: text });
    const state = await request(`/api/search?${query}`);
    if (version !== searchVersion) return;
    if (!state.connected) {
      render({ connected: false });
      showError("Connect Spotify again to search.");
      return;
    }
    renderSearchResults(state.tracks);
    setSearchStatus(state.tracks.length ? "" : "No songs found.");
  } catch (error) {
    if (version !== searchVersion) return;
    if (error.disconnected) {
      render({ connected: false });
      showError(error.message);
      return;
    }
    setSearchStatus(error.message);
  }
}

const auth = new URLSearchParams(location.search).get("auth");
const authMessages = {
  setup: "Set SPOTIFY_CLIENT_ID to your Spotify app’s Client ID, then restart Music App.",
  "hosting-setup": "Spotify sign-in still needs the Client ID and session key on the hosting service.",
  expired: "This sign-in link expired. Select Connect Spotify to try again.",
  declined: "Spotify access was declined. Connect again to enable playback controls.",
  failed: "Spotify sign-in failed. Check the Client ID and registered redirect URI.",
};
if (Object.hasOwn(authMessages, auth)) {
  showError(authMessages[auth]);
  history.replaceState(null, "", "/");
}

stylus.addEventListener("click", (event) => {
  if (!stylusDragged || event.detail === 0) togglePlayback();
});
stylus.addEventListener("pointerdown", startStylusDrag);
stylus.addEventListener("pointermove", moveStylusDrag);
stylus.addEventListener("pointerup", finishStylusDrag);
stylus.addEventListener("pointercancel", finishStylusDrag);
stylus.addEventListener("lostpointercapture", finishStylusDrag);
stylus.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  if (!event.repeat) skipTrack(event.key === "ArrowLeft" ? "previous" : "next");
});
localOutput.addEventListener("click", switchLocalOutput);
record.addEventListener("pointerdown", startTurning);
record.addEventListener("pointermove", turnRecord);
record.addEventListener("pointerup", stopTurning);
record.addEventListener("pointercancel", stopTurning);
record.addEventListener("lostpointercapture", stopTurning);
record.addEventListener("keydown", seekWithKeyboard);
recordTimes.addEventListener("click", () => setTrackTimesOpen(!trackTimesOpen));
document.addEventListener("pointerdown", dismissTrackTimes);
document.addEventListener("focusin", dismissTrackTimes);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && trackTimesOpen) {
    setTrackTimesOpen(false);
    recordTimes.focus();
  }
});
seekDuration.addEventListener("click", () => {
  showRemaining = !showRemaining;
  seekDuration.setAttribute("aria-label", showRemaining ? "Show total duration" : "Show time remaining");
  updateScrubber();
});
openSearch.addEventListener("click", () => {
  searchQuery.value = "";
  clearSearchResults();
  searchDialog.showModal();
  updateSearchViewport();
});
window.visualViewport?.addEventListener("resize", updateSearchViewport);
byId("close-search").addEventListener("click", () => searchDialog.close());
searchForm.addEventListener("submit", searchSongs);
searchQuery.addEventListener("input", clearSearchResults);
albumStack.addEventListener("click", openAlbumGallery);
byId("close-albums").addEventListener("click", () => albumGallery.close());
albumDeck.addEventListener("click", playFrontAlbum);
for (const eventName of ["animationend", "animationcancel"]) {
  albumDeck.addEventListener(eventName, (event) => {
    if (event.target !== movingAlbum) return;
    finishAlbumMotion();
    advanceAlbumDeck();
  });
}
document.addEventListener("wheel", turnAlbumWithWheel, { passive: false });
albumGallery.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  event.preventDefault();
  queueAlbumTurn(event.key === "ArrowDown" ? 1 : -1);
});
albumDeck.addEventListener("pointerdown", startAlbumDrag);
albumDeck.addEventListener("pointermove", moveAlbumDrag);
albumDeck.addEventListener("pointerup", finishAlbumDrag);
albumDeck.addEventListener("pointercancel", finishAlbumDrag);
albumDeck.addEventListener("lostpointercapture", finishAlbumDrag);
albumGallery.addEventListener("close", () => {
  albumWheelGesture = null;
  pendingAlbumTurn = 0;
  finishAlbumMotion();
  clearAlbumDrag();
  albumDragMoved = false;
});
window.addEventListener("storage", (event) => {
  if (event.key === albumHistoryKey) {
    albumHistory = readStoredList(albumHistoryKey).filter(hasTrackTitle).slice(0, albumHistoryLimit);
    renderTrackDetails();
  } else if (event.key === searchHistoryKey) {
    searchHistory = readStoredList(searchHistoryKey).filter((text) => typeof text === "string");
    if (searchDialog.open && !searchQuery.value.trim()) renderRecentSearches();
  }
});
renderTrackDetails();
syncPlayback();
