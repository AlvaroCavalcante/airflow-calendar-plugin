(function (global) {
    var MIN_GAP_MS = 1000;
    // Include runs that start shortly before the visible range and spill into it.
    var OVERLAP_PAD_MS = 12 * 60 * 60 * 1000;

    var calendar = null;
    var apiBase = '';
    var overlay = null;
    var columnsEl = null;
    var statusEl = null;
    var labelEl = null;
    var loaded = [];
    var barSig = '';
    var requestGen = 0;
    var activeKey = '';
    var activeController = null;
    var placeScheduled = false;

    function zoneName() {
        var tz = 'UTC';
        if (global.AirflowCalendarTimezone &&
                typeof global.AirflowCalendarTimezone.resolve === 'function') {
            tz = global.AirflowCalendarTimezone.resolve() || 'UTC';
        }
        if (!tz || tz === 'local') {
            try {
                return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
            } catch (e) {
                return 'UTC';
            }
        }
        if (tz === 'UTC' || tz === 'utc' || tz === 'GMT' || tz === 'Etc/UTC') {
            return 'UTC';
        }
        return tz;
    }

    function partMap(date, timeZone) {
        var fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: timeZone,
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        });
        var parts = {
            year: '0', month: '1', day: '1',
            hour: '0', minute: '0', second: '0',
        };
        fmt.formatToParts(date).forEach(function (part) {
            if (part.type !== 'literal') {
                parts[part.type] = part.value;
            }
        });
        if (parts.hour === '24') {
            parts.hour = '00';
        }
        return parts;
    }

    function offsetAt(ms, timeZone) {
        var parts = partMap(new Date(ms), timeZone);
        var asUtc = Date.UTC(
            Number(parts.year),
            Number(parts.month) - 1,
            Number(parts.day),
            Number(parts.hour),
            Number(parts.minute),
            Number(parts.second)
        );
        return asUtc - ms;
    }

    function zonedMidnight(year, month, day, timeZone) {
        var guess = Date.UTC(year, month - 1, day, 0, 0, 0);
        var utc = guess - offsetAt(guess, timeZone);
        return guess - offsetAt(utc, timeZone);
    }

    function todayBounds() {
        var timeZone = zoneName();
        var parts = partMap(new Date(), timeZone);
        var year = Number(parts.year);
        var month = Number(parts.month);
        var day = Number(parts.day);
        var start = zonedMidnight(year, month, day, timeZone);
        var next = new Date(Date.UTC(year, month - 1, day + 1));
        return {
            start: start,
            end: zonedMidnight(
                next.getUTCFullYear(),
                next.getUTCMonth() + 1,
                next.getUTCDate(),
                timeZone
            ),
        };
    }

    function visibleRange() {
        if (!calendar || !calendar.view) {
            return null;
        }
        var start = calendar.view.activeStart;
        var end = calendar.view.activeEnd;
        if (!start || !end) {
            return null;
        }
        var startMs = start.getTime();
        var endMs = end.getTime();
        if (!(endMs > startMs)) {
            return null;
        }
        return { start: startMs, end: endMs };
    }

    function overlaps(a, b) {
        return a.start < b.end && b.start < a.end;
    }

    function uncovered(start, end) {
        var gaps = [{ start: start, end: end }];
        loaded.forEach(function (interval) {
            var next = [];
            gaps.forEach(function (gap) {
                if (interval.end <= gap.start || interval.start >= gap.end) {
                    next.push(gap);
                    return;
                }
                if (interval.start > gap.start) {
                    next.push({ start: gap.start, end: interval.start });
                }
                if (interval.end < gap.end) {
                    next.push({ start: interval.end, end: gap.end });
                }
            });
            gaps = next;
        });
        return gaps.filter(function (gap) {
            return gap.end - gap.start >= MIN_GAP_MS;
        });
    }

    function orderedGaps(visible) {
        var today = todayBounds();
        var first = [];
        var rest = [];
        uncovered(visible.start, visible.end).forEach(function (gap) {
            var clipStart = Math.max(gap.start, today.start);
            var clipEnd = Math.min(gap.end, today.end);
            if (clipEnd - clipStart < MIN_GAP_MS) {
                rest.push(gap);
                return;
            }
            if (gap.start + MIN_GAP_MS < clipStart) {
                rest.push({ start: gap.start, end: clipStart });
            }
            first.push({ start: clipStart, end: clipEnd });
            if (clipEnd + MIN_GAP_MS < gap.end) {
                rest.push({ start: clipEnd, end: gap.end });
            }
        });
        rest.sort(function (a, b) {
            return a.start - b.start;
        });
        return first.concat(rest);
    }

    function remember(gap) {
        loaded.push({ start: gap.start, end: gap.end });
        loaded.sort(function (a, b) {
            return a.start - b.start;
        });
        var merged = [];
        loaded.forEach(function (interval) {
            var last = merged[merged.length - 1];
            if (!last || interval.start > last.end) {
                merged.push({ start: interval.start, end: interval.end });
                return;
            }
            if (interval.end > last.end) {
                last.end = interval.end;
            }
        });
        loaded = merged;
    }

    function restLabel() {
        var type = calendar && calendar.view && calendar.view.type;
        if (type === 'dayGridMonth') {
            return 'Loading the rest of the month…';
        }
        if (type === 'timeGridDay') {
            return 'Loading events…';
        }
        return 'Loading the rest of the week…';
    }

    function labelFor(gap, visible) {
        if (overlaps(gap, todayBounds())) {
            return 'Loading today…';
        }
        if (overlaps(visible, todayBounds())) {
            return restLabel();
        }
        return 'Loading events…';
    }

    function isRangeCovered(start, end) {
        var i;
        for (i = 0; i < loaded.length; i++) {
            if (loaded[i].start <= start + MIN_GAP_MS &&
                    loaded[i].end + MIN_GAP_MS >= end) {
                return true;
            }
        }
        return false;
    }

    function dayBoundsFromDate(isoDate) {
        var parts = String(isoDate || '').split('-');
        if (parts.length !== 3) {
            return null;
        }
        var year = Number(parts[0]);
        var month = Number(parts[1]);
        var day = Number(parts[2]);
        if (!year || !month || !day) {
            return null;
        }
        var timeZone = zoneName();
        var start = zonedMidnight(year, month, day, timeZone);
        var next = new Date(Date.UTC(year, month - 1, day + 1));
        return {
            start: start,
            end: zonedMidnight(
                next.getUTCFullYear(),
                next.getUTCMonth() + 1,
                next.getUTCDate(),
                timeZone
            ),
        };
    }

    function requestUrl(gap) {
        var params = new URLSearchParams();
        params.set('start', new Date(gap.start - OVERLAP_PAD_MS).toISOString());
        params.set('end', new Date(gap.end).toISOString());
        var joiner = apiBase.indexOf('?') >= 0 ? '&' : '?';
        return apiBase + joiner + params.toString();
    }

    function ensureOverlay() {
        if (overlay) {
            return overlay;
        }
        var host = document.getElementById('calendar');
        var parent = (host && host.parentNode) || document.body;
        if (parent && parent.style) {
            parent.style.position = parent.style.position || 'relative';
        }
        overlay = document.createElement('div');
        overlay.className = 'calendar-loading';
        overlay.hidden = true;
        overlay.setAttribute('role', 'status');
        overlay.setAttribute('aria-live', 'polite');
        columnsEl = document.createElement('div');
        columnsEl.className = 'calendar-loading-columns';
        columnsEl.setAttribute('aria-hidden', 'true');
        statusEl = document.createElement('div');
        statusEl.className = 'calendar-loading-status';
        var dots = document.createElement('span');
        dots.className = 'calendar-loading-dots';
        dots.setAttribute('aria-hidden', 'true');
        for (var i = 0; i < 3; i++) {
            dots.appendChild(document.createElement('i'));
        }
        labelEl = document.createElement('p');
        labelEl.className = 'calendar-loading-label';
        statusEl.appendChild(dots);
        statusEl.appendChild(labelEl);
        overlay.appendChild(columnsEl);
        overlay.appendChild(statusEl);
        parent.appendChild(overlay);
        return overlay;
    }

    function schedulePlace() {
        if (placeScheduled) {
            return;
        }
        placeScheduled = true;
        requestAnimationFrame(function () {
            placeScheduled = false;
            placeOverlay();
        });
    }

    function clipRect(a, b) {
        var top = Math.max(a.top, b.top);
        var bottom = Math.min(a.bottom, b.bottom);
        var left = Math.max(a.left, b.left);
        var right = Math.min(a.right, b.right);
        if (bottom - top < 24 || right - left < 12) {
            return null;
        }
        return { top: top, bottom: bottom, left: left, right: right };
    }

    function pendingColumns(host) {
        var nodes = host.querySelectorAll('.fc-timegrid-col[data-date]');
        if (!nodes.length) {
            nodes = host.querySelectorAll('.fc-daygrid-day[data-date]');
        }
        return nodes;
    }

    function columnFrame(col) {
        return col.querySelector('.fc-timegrid-col-frame')
            || col.querySelector('.fc-daygrid-day-frame')
            || col;
    }

    function placeOverlay() {
        if (!overlay || overlay.hidden || !columnsEl || !statusEl) {
            return;
        }
        var host = document.getElementById('calendar');
        var parent = overlay.parentNode;
        if (!host || !parent) {
            return;
        }
        var parentRect = parent.getBoundingClientRect();
        var body = host.querySelector('.fc-timegrid-body')
            || host.querySelector('.fc-daygrid-body');
        var scroller = body && typeof body.closest === 'function'
            ? body.closest('.fc-scroller')
            : null;
        var view = scroller || host.querySelector('.fc-view-harness') || host;
        var viewRect = view.getBoundingClientRect();
        var viewport = {
            top: 0,
            bottom: window.innerHeight || viewRect.bottom,
            left: 0,
            right: window.innerWidth || viewRect.right,
        };
        var visibleView = clipRect(viewRect, viewport) || viewRect;
        var cols = pendingColumns(host);
        var pending = [];
        var i;
        for (i = 0; i < cols.length; i++) {
            var bounds = dayBoundsFromDate(cols[i].getAttribute('data-date'));
            if (bounds && isRangeCovered(bounds.start, bounds.end)) {
                continue;
            }
            var box = clipRect(columnFrame(cols[i]).getBoundingClientRect(), visibleView);
            if (!box) {
                continue;
            }
            pending.push({
                date: cols[i].getAttribute('data-date') || String(i),
                box: box,
            });
        }
        var sig = '';
        for (i = 0; i < pending.length; i++) {
            sig += (i ? '|' : '') + pending[i].date +
                ((pending[i].box.bottom - pending[i].box.top) >= 120 ? 't' : 's');
        }
        if (sig !== barSig) {
            columnsEl.textContent = '';
            barSig = sig;
            for (i = 0; i < pending.length; i++) {
                appendColumnBars(pending[i].box, i);
            }
        } else {
            positionColumnBars(pending);
        }
        statusEl.style.left = ((visibleView.left + (visibleView.right - visibleView.left) / 2) - parentRect.left) + 'px';
        statusEl.style.top = ((visibleView.top + (visibleView.bottom - visibleView.top) / 2) - parentRect.top) + 'px';
    }

    function barSpecs(box, index) {
        var tall = (box.bottom - box.top) >= 120;
        var slots = tall ? [0.18, 0.46, 0.74] : [0.42, 0.7];
        var widths = tall ? [0.72, 0.5, 0.62] : [0.78, 0.58];
        var shift = (index % 3) * 0.04;
        var specs = [];
        var i;
        for (i = 0; i < slots.length; i++) {
            specs.push({
                topRatio: Math.min(slots[i] + shift, 0.82),
                widthRatio: widths[i],
                delay: ((index + i) * 0.12) + 's',
            });
        }
        return specs;
    }

    function placeBar(bar, box, spec, parentRect) {
        var height = box.bottom - box.top;
        var barHeight = height >= 120 ? 16 : 12;
        var top = box.top + height * spec.topRatio;
        bar.style.top = (top - parentRect.top) + 'px';
        bar.style.left = (box.left - parentRect.left + 5) + 'px';
        bar.style.width = Math.max(10, (box.right - box.left - 10) * spec.widthRatio) + 'px';
        bar.style.height = barHeight + 'px';
    }

    function appendColumnBars(box, index) {
        var parentRect = overlay.parentNode.getBoundingClientRect();
        var specs = barSpecs(box, index);
        var i;
        for (i = 0; i < specs.length; i++) {
            var bar = document.createElement('div');
            bar.className = 'calendar-loading-bar';
            bar.style.animationDelay = specs[i].delay;
            placeBar(bar, box, specs[i], parentRect);
            columnsEl.appendChild(bar);
        }
    }

    function positionColumnBars(pending) {
        var parentRect = overlay.parentNode.getBoundingClientRect();
        var bars = columnsEl.children;
        var cursor = 0;
        var i;
        for (i = 0; i < pending.length; i++) {
            var specs = barSpecs(pending[i].box, i);
            var s;
            for (s = 0; s < specs.length; s++) {
                if (!bars[cursor]) {
                    return;
                }
                placeBar(bars[cursor], pending[i].box, specs[s], parentRect);
                cursor += 1;
            }
        }
    }

    function setBusy(busy, label) {
        ensureOverlay();
        overlay.classList.remove('is-error');
        statusEl.onclick = null;
        var host = document.getElementById('calendar');
        if (!busy) {
            overlay.hidden = true;
            columnsEl.textContent = '';
            barSig = '';
            if (host) {
                host.removeAttribute('aria-busy');
            }
            return;
        }
        overlay.hidden = false;
        if (labelEl) {
            labelEl.textContent = label || 'Loading events…';
        }
        if (host) {
            host.setAttribute('aria-busy', 'true');
        }
        placeOverlay();
        schedulePlace();
    }

    function showError() {
        setBusy(true, 'Could not load events. Click to retry.');
        var host = document.getElementById('calendar');
        if (host) {
            host.removeAttribute('aria-busy');
        }
        overlay.classList.add('is-error');
        statusEl.onclick = function () {
            statusEl.onclick = null;
            overlay.classList.remove('is-error');
            activeKey = '';
            loadVisible();
        };
    }

    function isAbort(err) {
        return !!(err && (err.name === 'AbortError' || err.code === 20));
    }

    function newController() {
        if (typeof AbortController === 'function') {
            return new AbortController();
        }
        return { abort: function () {}, signal: undefined };
    }

    function runQueue(visible, gaps) {
        var gen = ++requestGen;
        if (activeController) {
            activeController.abort();
        }
        activeController = newController();
        activeKey = visible.start + ':' + visible.end;
        if (global.AirflowCalendarFilter) {
            global.AirflowCalendarFilter.setLoading(true);
        }

        function step(index) {
            if (gen !== requestGen) {
                return;
            }
            if (index >= gaps.length) {
                activeController = null;
                setBusy(false);
                if (global.AirflowCalendarFilter) {
                    global.AirflowCalendarFilter.setLoading(false);
                }
                return;
            }
            var gap = gaps[index];
            setBusy(true, labelFor(gap, visible));
            var headers = { Accept: 'application/json' };
            if (global.AirflowCalendarColors && global.AirflowCalendarColors.authHeaders) {
                headers = global.AirflowCalendarColors.authHeaders(headers);
            }
            var options = {
                credentials: 'same-origin',
                cache: 'no-store',
                headers: headers,
            };
            if (activeController.signal) {
                options.signal = activeController.signal;
            }
            fetch(requestUrl(gap), options)
                .then(function (response) {
                    if (!response.ok) {
                        throw new Error('HTTP ' + response.status);
                    }
                    return response.json();
                })
                .then(function (payload) {
                    if (gen !== requestGen) {
                        return;
                    }
                    remember(gap);
                    var events = (payload && payload.events) || [];
                    var catalog = payload && payload.dag_catalog;
                    if (global.AirflowCalendarSlots) {
                        global.AirflowCalendarSlots.ingest(
                            payload && payload.pools,
                            payload && payload.slot_usage
                        );
                    }
                    if (global.AirflowCalendarFilter) {
                        global.AirflowCalendarFilter.ingest(events, catalog);
                    }
                    step(index + 1);
                })
                .catch(function (err) {
                    if (isAbort(err) || gen !== requestGen) {
                        return;
                    }
                    activeController = null;
                    if (global.AirflowCalendarFilter) {
                        global.AirflowCalendarFilter.setLoading(false);
                    }
                    showError();
                });
        }

        step(0);
    }

    function loadVisible() {
        if (!apiBase) {
            return;
        }
        var visible = visibleRange();
        if (!visible) {
            return;
        }
        var key = visible.start + ':' + visible.end;
        var gaps = orderedGaps(visible);
        if (!gaps.length) {
            activeKey = key;
            setBusy(false);
            if (global.AirflowCalendarFilter) {
                global.AirflowCalendarFilter.setLoading(false);
            }
            return;
        }
        if (key === activeKey && activeController) {
            return;
        }
        runQueue(visible, gaps);
    }

    function start(cal, base) {
        calendar = cal;
        apiBase = base || '';
        ensureOverlay();
        if (cal && typeof cal.on === 'function') {
            cal.on('datesSet', loadVisible);
        }
        window.addEventListener('resize', schedulePlace);
        window.addEventListener('scroll', schedulePlace, true);
        loadVisible();
    }

    global.AirflowCalendarLoader = {
        start: start,
    };
}(window));
