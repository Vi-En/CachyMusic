const paths = {
    download: 'M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4',
    downloadPlay: 'M8 3v10m-4-4 4 4 4-4M3 16v5h10v-5M16 8v11l6-5.5Z',
    pause: 'M9 5v14M15 5v14',
    retry: 'M20 7v6h-6M20 13a8 8 0 1 0-2 5',
    check: 'm5 12 4 4L19 6',
    pending: 'M12 7v5l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
    warning: 'M12 3 2 21h20L12 3Zm0 6v5m0 3h.01',
    library: 'M4 4h4v16H4ZM10 4h4v16h-4ZM16 5l4-1 4 15-4 1Z',
    close: 'm6 6 12 12M18 6 6 18',
    info: 'M12 11v5m0-8h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
    music: 'M9 18V5l12-2v13M9 18a3 2 0 1 1-6 0 3 2 0 0 1 6 0Zm12-2a3 2 0 1 1-6 0 3 2 0 0 1 6 0Z',
    both: 'm8 9 4-4 4 4m-8 6 4 4 4-4',
    play: 'M8 5v14l12-7Z',
    up: 'm6 15 6-6 6 6',
    down: 'm6 9 6 6 6-6',
    search: 'm16 16 4 4M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z'
};

export function uiIcon(name) {
    return `<svg class="uiIcon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}
