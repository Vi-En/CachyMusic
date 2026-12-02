// Local-only export. Fixed 1600x2200 dimensions, bounded rank count, no remote fonts or external artwork.
export function formatActivityDay(day) {
    return new Intl.DateTimeFormat('en-US', { month: 'long', day: '2-digit', year: 'numeric' }).format(new Date(`${day}T12:00:00`));
}

export function formatActivityTime(ms, count = 0) {
    if (!ms && count) return 'Playtime not recorded';
    const sec = Math.floor(Math.max(0, ms) / 1000);
    return `${Math.floor(sec / 3600)}h ${Math.floor(sec / 60) % 60}m ${sec % 60}s of playtime`;
}

function compactPlaytime(ms, plays) {
    if (!ms) return plays > 0 ? { main: '—', sub: 'Duration tracking off' } : { main: '0m', sub: 'No recorded playtime' };
    const sec = Math.floor(Math.max(0, ms) / 1000);
    const h = Math.floor(sec / 3600);
    const m = Math.floor(sec / 60) % 60;
    const s = sec % 60;
    if (h > 0) return { main: `${h}h ${m}m`, sub: 'Active listening time' };
    if (m > 0) return { main: `${m}m ${s}s`, sub: 'Active listening time' };
    return { main: `${Math.max(1, s)}s`, sub: 'Active listening time' };
}

function computeStreak(recent = []) {
    let best = 0;
    let cur = 0;
    let peakCount = 0;
    let peakDay = null;
    let totalMs = 0;
    for (const entry of recent) {
        const count = Number(entry?.count) || 0;
        const ms = Number(entry?.ms) || 0;
        totalMs += ms;
        if (count > 0 || ms > 0) {
            cur++;
            if (cur > best) best = cur;
        } else {
            cur = 0;
        }
        if (count > peakCount) {
            peakCount = count;
            peakDay = entry?.day || null;
        }
    }
    return { bestStreak: best, peakCount, peakDay, totalMs };
}

function computeListenerTier(plays) {
    const tiers = [
        { name: 'Listener', min: 0, next: 1, nextName: 'First Spin' },
        { name: 'First Spin', min: 1, next: 10, nextName: 'Regular' },
        { name: 'Regular', min: 10, next: 50, nextName: 'Devotee' },
        { name: 'Devotee', min: 50, next: 200, nextName: 'Archivist' },
        { name: 'Archivist', min: 200, next: 500, nextName: 'Audiophile' },
        { name: 'Audiophile', min: 500, next: 1500, nextName: 'Maestro' },
        { name: 'Maestro', min: 1500, next: null, nextName: null },
    ];
    let current = tiers[0];
    for (const tier of tiers) {
        if (plays >= tier.min) current = tier;
    }
    const span = current.next ? (current.next - current.min) : 1;
    const progress = current.next ? Math.max(0.06, Math.min(1, (plays - current.min) / span)) : 1;
    const remaining = current.next ? Math.max(0, current.next - plays) : 0;
    return { ...current, progress, remaining };
}

function resolvePalette(doc) {
    const probeCanvas = doc.createElement('canvas');
    probeCanvas.width = 1;
    probeCanvas.height = 1;
    const probe = probeCanvas.getContext('2d', { willReadFrequently: true });

    const toRgb = (cssColor, fallbackRgb) => {
        if (!probe || !cssColor) return fallbackRgb;
        probe.clearRect(0, 0, 1, 1);
        probe.fillStyle = '#010203';
        probe.fillStyle = cssColor;
        if (probe.fillStyle === '#010203' && cssColor !== '#010203') return fallbackRgb;
        probe.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
        return a > 0 ? [r, g, b] : fallbackRgb;
    };

    const rgba = ([r, g, b], a = 1) => `rgba(${r}, ${g}, ${b}, ${a})`;
    const luma = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

    let style = null;
    try {
        const root = doc.documentElement;
        if (root && doc.defaultView?.getComputedStyle) style = doc.defaultView.getComputedStyle(root);
    } catch (_) {}

    const readVar = (name) => style?.getPropertyValue(name)?.trim() || '';
    const canvasRgb = toRgb(readVar('--bg-canvas'), [18, 20, 24]);
    const isLight = luma(canvasRgb) > 0.55;
    const surface1Rgb = toRgb(readVar('--bg-surface-1'), isLight ? [255, 255, 255] : [27, 30, 36]);
    const surface2Rgb = toRgb(readVar('--bg-surface-2'), isLight ? [241, 243, 247] : [37, 41, 49]);
    const inkRgb = toRgb(readVar('--text-primary'), isLight ? [20, 23, 28] : [244, 245, 247]);
    const secondaryRgb = toRgb(readVar('--text-secondary'), isLight ? [75, 82, 95] : [182, 188, 198]);
    const mutedRgb = toRgb(readVar('--text-muted'), isLight ? [112, 120, 134] : [140, 147, 160]);
    const accentRgb = toRgb(readVar('--accent-color'), isLight ? [14, 124, 97] : [116, 224, 189]);
    const onAccent = luma(accentRgb) > 0.56 ? '#101417' : '#ffffff';

    return {
        isLight,
        canvas: rgba(canvasRgb, 1),
        card: rgba(surface1Rgb, 1),
        cardAlt: rgba(surface2Rgb, 1),
        border: rgba(inkRgb, isLight ? 0.11 : 0.10),
        divider: rgba(inkRgb, isLight ? 0.08 : 0.07),
        ink: rgba(inkRgb, 1),
        secondary: rgba(secondaryRgb, 1),
        muted: rgba(mutedRgb, 1),
        accent: rgba(accentRgb, 1),
        accentSoft: rgba(accentRgb, isLight ? 0.13 : 0.15),
        accentBorder: rgba(accentRgb, isLight ? 0.36 : 0.38),
        accentGlow: rgba(accentRgb, isLight ? 0.09 : 0.12),
        trackBg: rgba(inkRgb, isLight ? 0.08 : 0.09),
        shadow: isLight ? 'rgba(15, 23, 42, 0.08)' : 'rgba(0, 0, 0, 0.34)',
        onAccent,
        accentRgb,
        rgba,
    };
}

export function renderListeningImage(data, doc = document) {
    const canvas = doc.createElement('canvas');
    canvas.width = 1600;
    canvas.height = 2200;
    const c = canvas.getContext('2d');
    if (!c) throw Error('Image rendering unavailable');

    const pal = resolvePalette(doc);
    const fontFamily = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    const recent = Array.isArray(data?.recent) ? data.recent : [];
    const topArtists = Array.isArray(data?.topArtists) ? data.topArtists.slice(0, 5) : [];
    const items = Array.isArray(data?.items) ? data.items.slice(0, 8) : [];
    const plays = Number(data?.plays) || 0;
    const uniqueTracks = Number(data?.total) || 0;
    const activeDays = Number(data?.activeDays) || 0;
    const period = String(data?.period || 'All time');

    const { bestStreak, peakCount, peakDay, totalMs } = computeStreak(recent);
    const tier = computeListenerTier(plays);
    const playtime = compactPlaytime(totalMs, plays);

    function roundRectPath(x, y, w, h, r) {
        const rad = Math.min(r, w / 2, h / 2);
        c.beginPath();
        c.moveTo(x + rad, y);
        c.arcTo(x + w, y, x + w, y + h, rad);
        c.arcTo(x + w, y + h, x, y + h, rad);
        c.arcTo(x, y + h, x, y, rad);
        c.arcTo(x, y, x + w, y, rad);
        c.closePath();
    }

    function drawCard(x, y, w, h, r = 24, fill = pal.card, stroke = pal.border) {
        c.save();
        c.shadowColor = pal.shadow;
        c.shadowBlur = pal.isLight ? 20 : 28;
        c.shadowOffsetY = 8;
        roundRectPath(x, y, w, h, r);
        c.fillStyle = fill;
        c.fill();
        c.restore();
        if (stroke) {
            roundRectPath(x, y, w, h, r);
            c.strokeStyle = stroke;
            c.lineWidth = 1.5;
            c.stroke();
        }
    }

    function drawText(str, x, y, { size = 30, color = pal.ink, weight = 500, maxWidth = 1360, align = 'left' } = {}) {
        c.save();
        c.font = `${weight} ${size}px ${fontFamily}`;
        c.fillStyle = color;
        c.textAlign = align;
        c.textBaseline = 'alphabetic';
        let textStr = String(str ?? '');
        if (maxWidth > 0 && c.measureText(textStr).width > maxWidth) {
            const chars = Array.from(textStr);
            while (chars.length > 0 && c.measureText(`${chars.join('')}…`).width > maxWidth) {
                chars.pop();
            }
            textStr = `${chars.join('')}…`;
        }
        c.fillText(textStr, x, y);
        c.restore();
        c.font = `${weight} ${size}px ${fontFamily}`;
        return c.measureText(textStr).width;
    }

    function drawPill(x, y, label, { bg = pal.cardAlt, stroke = pal.border, color = pal.secondary, size = 22, weight = 600, padX = 18, height = 42, dotColor = null } = {}) {
        c.font = `${weight} ${size}px ${fontFamily}`;
        const labelW = c.measureText(label).width;
        const dotOffset = dotColor ? 18 : 0;
        const w = Math.round(labelW + padX * 2 + dotOffset);
        roundRectPath(x, y, w, height, height / 2);
        c.fillStyle = bg;
        c.fill();
        if (stroke) {
            c.strokeStyle = stroke;
            c.lineWidth = 1.5;
            c.stroke();
        }
        if (dotColor) {
            c.beginPath();
            c.arc(x + padX + 4, y + height / 2, 5, 0, Math.PI * 2);
            c.fillStyle = dotColor;
            c.fill();
        }
        drawText(label, x + padX + dotOffset, y + height / 2 + size * 0.34, { size, color, weight, maxWidth: w - padX });
        return w;
    }

    // Background + subtle upper atmospheric glow
    c.fillStyle = pal.canvas;
    c.fillRect(0, 0, 1600, 2200);
    const glow = c.createRadialGradient(1320, 140, 40, 1320, 140, 760);
    glow.addColorStop(0, pal.accentGlow);
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = glow;
    c.fillRect(0, 0, 1600, 900);

    // 1. Header + Listener Tier Card
    drawText('CACHYMUSIC · LISTENING ACTIVITY', 80, 114, { size: 22, color: pal.accent, weight: 700, maxWidth: 940 });
    drawText('Listening Activity', 80, 190, { size: 68, color: pal.ink, weight: 700, maxWidth: 940 });
    const pillW = drawPill(80, 224, period, { bg: pal.accentSoft, stroke: pal.accentBorder, color: pal.accent, size: 22, weight: 600, height: 44, padX: 20 });
    const subtitleRight = totalMs > 0 ? `${playtime.main} logged` : (plays > 0 ? 'Session breakdown' : 'Ready to record');
    drawText(subtitleRight, 80 + pillW + 20, 254, { size: 24, color: pal.secondary, weight: 500, maxWidth: 920 - pillW - 20 });

    // Tier progress card
    drawCard(1056, 84, 464, 192, 24);
    const ringCx = 1144;
    const ringCy = 180;
    const ringR = 50;
    c.beginPath();
    c.arc(ringCx, ringCy, ringR, 0, Math.PI * 2);
    c.strokeStyle = pal.trackBg;
    c.lineWidth = 10;
    c.stroke();

    c.beginPath();
    c.arc(ringCx, ringCy, ringR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * tier.progress);
    c.strokeStyle = pal.accent;
    c.lineWidth = 10;
    c.lineCap = 'round';
    c.stroke();

    const pctText = tier.next ? `${Math.round((plays / tier.next) * 100)}%` : 'MAX';
    drawText(pctText, ringCx, ringCy + 8, { size: 22, color: pal.ink, weight: 700, align: 'center', maxWidth: 74 });
    drawText('LISTENER TIER', 1222, 134, { size: 19, color: pal.muted, weight: 700, maxWidth: 270 });
    drawText(tier.name, 1222, 178, { size: 34, color: pal.ink, weight: 700, maxWidth: 270 });
    const tierSub = tier.next ? `${tier.remaining.toLocaleString()} plays to ${tier.nextName}` : 'Highest listening tier';
    drawText(tierSub, 1222, 214, { size: 21, color: pal.accent, weight: 600, maxWidth: 270 });
    drawText(`Best streak · ${bestStreak} ${bestStreak === 1 ? 'day' : 'days'}`, 1222, 246, { size: 20, color: pal.secondary, weight: 500, maxWidth: 270 });

    // 2. KPI Stat Grid (4 elevated cards)
    const kpiY = 316;
    const kpiH = 172;
    const kpiW = 345;
    const kpiGap = 20;
    const topArtistShare = plays > 0 && topArtists.length ? Math.round((topArtists[0][1] / plays) * 100) : 0;
    const kpis = [
        { label: 'PLAYS', value: plays.toLocaleString(), sub: topArtists.length ? `Top artist ${topArtistShare}%` : 'Total track spins' },
        { label: 'UNIQUE TRACKS', value: uniqueTracks.toLocaleString(), sub: plays > 0 ? `${(plays / Math.max(1, uniqueTracks)).toFixed(1)} avg replays` : 'Distinct recordings' },
        { label: 'ACTIVE DAYS', value: activeDays.toLocaleString(), sub: `Best streak ${bestStreak}d` },
        { label: 'LISTENING TIME', value: playtime.main, sub: playtime.sub },
    ];
    kpis.forEach((kpi, idx) => {
        const kx = 80 + idx * (kpiW + kpiGap);
        drawCard(kx, kpiY, kpiW, kpiH, 22);
        drawText(kpi.label, kx + 28, kpiY + 46, { size: 19, color: pal.muted, weight: 700, maxWidth: kpiW - 56 });
        drawText(kpi.value, kx + 28, kpiY + 112, { size: 52, color: idx === 0 && plays > 0 ? pal.accent : pal.ink, weight: 700, maxWidth: kpiW - 56 });
        drawText(kpi.sub, kx + 28, kpiY + 148, { size: 20, color: pal.secondary, weight: 500, maxWidth: kpiW - 56 });
    });

    // 3. Listening Cadence Card
    const cadY = 516;
    const cadH = 248;
    drawCard(80, cadY, 1440, cadH, 24);
    drawText('Listening cadence', 120, cadY + 54, { size: 30, color: pal.ink, weight: 700, maxWidth: 600 });
    const peakLabel = peakCount > 0 && peakDay ? `Peak ${peakCount} plays · ${peakDay}` : 'No plays recorded in window';
    drawText(peakLabel, 1480, cadY + 52, { size: 22, color: pal.secondary, weight: 600, align: 'right', maxWidth: 680 });

    const chartX = 120;
    const chartY = cadY + 86;
    const chartW = 1360;
    const chartH = 104;
    const baseLineY = chartY + chartH;

    // Downsample into at most 48 clean bars
    const rawBuckets = recent.length ? recent : [{ day: '', count: 0, ms: 0 }];
    const maxBars = 48;
    const bars = [];
    if (rawBuckets.length <= maxBars) {
        for (const item of rawBuckets) bars.push({ count: Number(item.count) || 0, ms: Number(item.ms) || 0 });
    } else {
        const step = rawBuckets.length / maxBars;
        for (let b = 0; b < maxBars; b++) {
            const start = Math.floor(b * step);
            const end = Math.min(rawBuckets.length, Math.floor((b + 1) * step));
            let cSum = 0;
            let mSum = 0;
            for (let k = start; k < end; k++) {
                cSum += Number(rawBuckets[k].count) || 0;
                mSum += Number(rawBuckets[k].ms) || 0;
            }
            bars.push({ count: cSum, ms: mSum });
        }
    }

    const barMax = Math.max(1, ...bars.map(b => (b.count > 0 ? b.count : b.ms > 0 ? 1 : 0)));
    const slotW = chartW / bars.length;
    const barW = Math.max(8, Math.min(26, slotW * 0.62));
    c.fillStyle = pal.divider;
    c.fillRect(chartX, baseLineY, chartW, 1.5);

    bars.forEach((b, idx) => {
        const val = b.count > 0 ? b.count : (b.ms > 0 ? 0.5 : 0);
        const bx = chartX + idx * slotW + (slotW - barW) / 2;
        if (val <= 0) {
            roundRectPath(bx, baseLineY - 6, barW, 6, 3);
            c.fillStyle = pal.trackBg;
            c.fill();
            return;
        }
        const ratio = val / barMax;
        const h = Math.max(18, Math.round(ratio * (chartH - 6)));
        const by = baseLineY - h;
        roundRectPath(bx, by, barW, h, Math.min(8, barW / 2));
        c.fillStyle = pal.rgba(pal.accentRgb, ratio >= 0.75 ? 1 : ratio >= 0.4 ? 0.78 : 0.55);
        c.fill();
    });

    const spanLabel = recent.length >= 2
        ? `${formatActivityDay(recent[0].day)} – ${formatActivityDay(recent.at(-1).day)}`
        : (recent.length === 1 ? formatActivityDay(recent[0].day) : period);
    drawText(spanLabel, 120, cadY + 222, { size: 20, color: pal.muted, weight: 500, maxWidth: 900 });
    drawText(`${bars.length} ${bars.length === 1 ? 'interval' : 'intervals'}`, 1480, cadY + 222, { size: 20, color: pal.muted, weight: 500, align: 'right', maxWidth: 320 });

    // 4. Top Artists Card
    const artY = 792;
    const artH = 448;
    drawCard(80, artY, 1440, artH, 24);
    drawText('Top artists', 120, artY + 54, { size: 32, color: pal.ink, weight: 700, maxWidth: 600 });
    drawText(topArtists.length ? `${topArtists.length} ranked` : 'No activity yet', 1480, artY + 52, { size: 22, color: pal.muted, weight: 600, align: 'right', maxWidth: 320 });
    c.fillStyle = pal.divider;
    c.fillRect(120, artY + 76, 1360, 1.5);

    if (!topArtists.length) {
        drawText('No artist plays recorded for this period yet.', 120, artY + 152, { size: 28, color: pal.muted, weight: 500, maxWidth: 1320 });
    } else {
        const maxArtist = Math.max(1, topArtists[0][1]);
        topArtists.forEach(([name, count], idx) => {
            const ry = artY + 126 + idx * 62;
            const isTop = idx === 0;
            roundRectPath(120, ry - 26, 46, 34, 10);
            c.fillStyle = isTop ? pal.accent : pal.cardAlt;
            c.fill();
            drawText(String(idx + 1).padStart(2, '0'), 143, ry - 2, {
                size: 20,
                color: isTop ? pal.onAccent : pal.secondary,
                weight: 700,
                align: 'center',
                maxWidth: 40,
            });
            drawText(name, 188, ry - 1, { size: 29, color: pal.ink, weight: isTop ? 700 : 600, maxWidth: 580 });

            const trackX = 800;
            const trackW = 430;
            roundRectPath(trackX, ry - 14, trackW, 10, 5);
            c.fillStyle = pal.trackBg;
            c.fill();
            const fillW = Math.max(12, Math.round((count / maxArtist) * trackW));
            roundRectPath(trackX, ry - 14, fillW, 10, 5);
            c.fillStyle = pal.rgba(pal.accentRgb, isTop ? 1 : 0.72);
            c.fill();

            const share = plays > 0 ? Math.round((count / plays) * 100) : 100;
            drawText(`${count.toLocaleString()} ${count === 1 ? 'play' : 'plays'} · ${share}%`, 1480, ry - 1, {
                size: 24,
                color: isTop ? pal.ink : pal.secondary,
                weight: 600,
                align: 'right',
                maxWidth: 230,
            });
        });
        if (topArtists.length < 5) {
            c.fillStyle = pal.divider;
            c.fillRect(120, artY + 382, 1360, 1.5);
            drawText(
                `${topArtists[0][0]} leads this period with ${topArtistShare}% of recorded plays across ${uniqueTracks.toLocaleString()} unique ${uniqueTracks === 1 ? 'track' : 'tracks'}.`,
                120,
                artY + 420,
                { size: 22, color: pal.secondary, weight: 500, maxWidth: 1360 }
            );
        }
    }

    // 5. Top Tracks Card + Milestones Strip
    const trkY = 1268;
    const trkH = 788;
    drawCard(80, trkY, 1440, trkH, 24);
    drawText('Top tracks', 120, trkY + 54, { size: 32, color: pal.ink, weight: 700, maxWidth: 600 });
    drawText(items.length ? `Top ${items.length}` : 'No activity yet', 1480, trkY + 52, { size: 22, color: pal.muted, weight: 600, align: 'right', maxWidth: 320 });
    c.fillStyle = pal.divider;
    c.fillRect(120, trkY + 76, 1360, 1.5);

    if (!items.length) {
        drawText('No track plays recorded for this period yet.', 120, trkY + 152, { size: 28, color: pal.muted, weight: 500, maxWidth: 1320 });
    } else {
        const maxItem = Math.max(1, items[0].count || 1);
        items.forEach((r, idx) => {
            const ry = trkY + 124 + idx * 71;
            const isTop = idx === 0;
            if (idx > 0) {
                c.fillStyle = pal.divider;
                c.fillRect(188, ry - 41, 1292, 1);
            }
            roundRectPath(120, ry - 20, 46, 34, 10);
            c.fillStyle = isTop ? pal.accent : pal.cardAlt;
            c.fill();
            drawText(String(idx + 1).padStart(2, '0'), 143, ry + 4, {
                size: 20,
                color: isTop ? pal.onAccent : pal.secondary,
                weight: 700,
                align: 'center',
                maxWidth: 40,
            });
            drawText(r.title || 'Unknown track', 188, ry - 2, { size: 27, color: pal.ink, weight: isTop ? 700 : 600, maxWidth: 640 });
            drawText(r.artist || 'Unknown artist', 188, ry + 26, { size: 21, color: pal.muted, weight: 400, maxWidth: 640 });

            const barX = 870;
            const barW = 390;
            roundRectPath(barX, ry + 2, barW, 8, 4);
            c.fillStyle = pal.trackBg;
            c.fill();
            const fillW = Math.max(10, Math.round(((Number(r.count) || 0) / maxItem) * barW));
            roundRectPath(barX, ry + 2, fillW, 8, 4);
            c.fillStyle = pal.rgba(pal.accentRgb, isTop ? 1 : 0.72);
            c.fill();

            const cnt = Number(r.count) || 0;
            drawText(`${cnt.toLocaleString()} ${cnt === 1 ? 'play' : 'plays'}`, 1480, ry + 12, {
                size: 24,
                color: isTop ? pal.ink : pal.secondary,
                weight: 600,
                align: 'right',
                maxWidth: 195,
            });
        });
    }

    // Milestones strip at bottom of Top Tracks card
    c.fillStyle = pal.divider;
    c.fillRect(120, trkY + 676, 1360, 1.5);
    drawText('MILESTONES', 120, trkY + 710, { size: 18, color: pal.muted, weight: 700, maxWidth: 260 });
    const milestones = [
        { label: 'First Spin', unlocked: plays >= 1 },
        { label: '10 Unique', unlocked: uniqueTracks >= 10 },
        { label: '3d Streak', unlocked: bestStreak >= 3 },
        { label: '50 Plays', unlocked: plays >= 50 },
        { label: '5h Logged', unlocked: totalMs >= 5 * 3600 * 1000 },
        { label: '250 Plays', unlocked: plays >= 250 },
    ];
    let chipX = 120;
    const chipY = trkY + 724;
    for (const m of milestones) {
        const w = drawPill(chipX, chipY, m.label, {
            bg: m.unlocked ? pal.accentSoft : pal.cardAlt,
            stroke: m.unlocked ? pal.accentBorder : pal.border,
            color: m.unlocked ? pal.ink : pal.muted,
            size: 20,
            weight: m.unlocked ? 700 : 500,
            padX: 18,
            height: 40,
            dotColor: m.unlocked ? pal.accent : pal.muted,
        });
        chipX += w + 14;
    }

    // 6. Footer
    c.fillStyle = pal.divider;
    c.fillRect(80, 2092, 1440, 1.5);
    drawText('CachyMusic · Local listening history', 80, 2142, { size: 22, color: pal.muted, weight: 500, maxWidth: 760 });
    const generated = new Intl.DateTimeFormat('en-US', { month: 'short', day: '2-digit', year: 'numeric' }).format(new Date());
    drawText(`Generated ${generated}`, 1520, 2142, { size: 22, color: pal.muted, weight: 500, align: 'right', maxWidth: 500 });

    return canvas;
}

export async function exportListeningImage(data) {
    const canvas = renderListeningImage(data);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw Error('Could not encode PNG');
    if (typeof window.AndroidBridge?.saveActivityPng === 'function') {
        const base64 = canvas.toDataURL('image/png').split(',')[1];
        if (!window.AndroidBridge.saveActivityPng(base64)) {
            throw Error('Another export is pending or the image is too large.');
        }
        return;
    }
    const file = new File([blob], 'CachyMusic-activity.png', { type: 'image/png' });
    if (navigator.canShare?.({ files: [file] })) {
        try {
            await navigator.share({ files: [file], title: 'Listening activity' });
            return;
        } catch (e) {
            if (e.name === 'AbortError') return;
        }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
}
