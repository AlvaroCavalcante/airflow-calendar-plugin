(function (global) {
    var STORAGE_KEY = 'airflow-calendar-pool';
    var DEFAULT_POOL = 'default_pool';
    var DEFAULT_COLOR = '#039BE5';
    var TIME_VIEWS = { timeGridWeek: true, timeGridDay: true };

    var poolList = [];
    var usageByDag = {};
    var selectedPool = '';
    var pinnedPool = '';
    var boundCalendar = null;
    var barEl = null;
    var panelEl = null;
    var headEl = null;
    var dateEl = null;
    var viewEl = null;
    var canvasEl = null;
    var emptyEl = null;
    var chipSig = '';
    var scheduled = false;
    var layoutRetries = 0;
    var sizeObserver = null;
    var observedScroller = null;
    var panelMode = '';
    var boundScroller = null;
    var clockFormat = null;
    var clockFormatZone = '';

    function readStorage(key) {
        try {
            return localStorage.getItem(key) || '';
        } catch (e) {
            return '';
        }
    }

    function writeStorage(key, value) {
        try {
            localStorage.setItem(key, value);
        } catch (e) { /* ignore */ }
    }

    function eventDagId(event) {
        var props = event && event.extendedProps;
        if (props && props.dag_id) {
            return props.dag_id;
        }
        return (event && event.title) || '';
    }

    function safeColor(value) {
        if (typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value)) {
            return value;
        }
        return DEFAULT_COLOR;
    }

    function asSlots(value) {
        var number = Number(value);
        if (!isFinite(number) || number <= 0) {
            return 0;
        }
        return Math.round(number);
    }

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
        if (tz === 'utc' || tz === 'GMT' || tz === 'Etc/UTC') {
            return 'UTC';
        }
        return tz;
    }

    function clockFormatter(timeZone) {
        if (clockFormat && clockFormatZone === timeZone) {
            return clockFormat;
        }
        clockFormatZone = timeZone;
        clockFormat = new Intl.DateTimeFormat('en-US', {
            timeZone: timeZone,
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        });
        return clockFormat;
    }

    function partMap(date, timeZone) {
        var parts = {
            year: '0', month: '1', day: '1',
            hour: '0', minute: '0', second: '0',
        };
        clockFormatter(timeZone).formatToParts(date).forEach(function (part) {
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

    function zonedFromMinutes(year, month, day, minutes, timeZone) {
        var hour = Math.floor(minutes / 60);
        var minute = minutes % 60;
        var guess = Date.UTC(year, month - 1, day, hour, minute, 0);
        var utc = guess - offsetAt(guess, timeZone);
        return guess - offsetAt(utc, timeZone);
    }

    function nextDate(year, month, day) {
        var shifted = new Date(Date.UTC(year, month - 1, day + 1));
        return {
            year: shifted.getUTCFullYear(),
            month: shifted.getUTCMonth() + 1,
            day: shifted.getUTCDate(),
        };
    }

    function parseClock(value) {
        var parts = String(value || '').split(':');
        if (!parts.length) {
            return 0;
        }
        var hours = Number(parts[0]);
        var minutes = Number(parts[1]);
        if (!isFinite(hours)) {
            hours = 0;
        }
        if (!isFinite(minutes)) {
            minutes = 0;
        }
        return hours * 60 + minutes;
    }

    function optionMinutes(calendar, name, fallback) {
        var raw = fallback;
        try {
            raw = calendar.getOption(name) || fallback;
        } catch (e) { /* keep fallback */ }
        if (typeof raw === 'string') {
            return parseClock(raw);
        }
        var ms = raw && (raw.milliseconds || raw.ms);
        if (ms) {
            return Math.max(1, Math.round(ms / 60000));
        }
        return parseClock(fallback);
    }

    function viewType() {
        return (boundCalendar && boundCalendar.view && boundCalendar.view.type) || '';
    }

    function visibleEvents() {
        if (!global.AirflowCalendarFilter ||
                typeof global.AirflowCalendarFilter.visibleEvents !== 'function') {
            return [];
        }
        return global.AirflowCalendarFilter.visibleEvents() || [];
    }

    function prepareEvents(events) {
        var prepared = [];
        (events || []).forEach(function (event) {
            var dagId = eventDagId(event);
            var usage = usageByDag[dagId];
            if (!usage || !usage.pools) {
                return;
            }
            var pools = {};
            var any = false;
            Object.keys(usage.pools).forEach(function (name) {
                var slots = asSlots(usage.pools[name] && usage.pools[name].slots);
                if (slots > 0) {
                    pools[name] = slots;
                    any = true;
                }
            });
            if (!any) {
                return;
            }
            var start = Date.parse(event.start);
            var end = Date.parse(event.end || event.start);
            if (!(end > start)) {
                return;
            }
            prepared.push({
                dagId: dagId,
                start: start,
                end: end,
                color: safeColor(event.backgroundColor),
                maxRuns: asSlots(usage.max_active_runs),
                pools: pools,
            });
        });
        return prepared;
    }

    function foldRuns(byDag) {
        var parts = [];
        Object.keys(byDag).sort().forEach(function (dagId) {
            var item = byDag[dagId];
            var runs = item.runs;
            if (item.maxRuns && runs > item.maxRuns) {
                runs = item.maxRuns;
            }
            var slots = item.perRun * runs;
            if (slots <= 0) {
                return;
            }
            parts.push({
                dagId: dagId,
                slots: slots,
                color: item.color,
            });
        });
        var total = 0;
        parts.forEach(function (part) {
            total += part.slots;
        });
        return { parts: parts, total: total };
    }

    function dateParts(isoDate) {
        var pieces = String(isoDate || '').split('-');
        if (pieces.length !== 3) {
            return null;
        }
        var year = Number(pieces[0]);
        var month = Number(pieces[1]);
        var day = Number(pieces[2]);
        if (!year || !month || !day) {
            return null;
        }
        return { year: year, month: month, day: day };
    }

    function columnEntries(root, timeGrid) {
        var selector = timeGrid
            ? '.fc-timegrid-body .fc-timegrid-col[data-date]'
            : '.fc-daygrid-body .fc-daygrid-day[data-date]';
        var nodes = root.querySelectorAll(selector);
        if (!nodes.length && !timeGrid) {
            nodes = root.querySelectorAll('.fc-daygrid-day[data-date]');
        }
        var columns = [];
        var seen = {};
        for (var i = 0; i < nodes.length; i++) {
            var iso = nodes[i].getAttribute('data-date');
            if (!iso || seen[iso]) {
                continue;
            }
            seen[iso] = true;
            columns.push({ iso: iso, node: nodes[i], parts: dateParts(iso) });
        }
        return columns;
    }

    function dayBuckets(parts, zone, minMinutes, maxMinutes, step) {
        var buckets = [];
        var minute;
        for (minute = minMinutes; minute < maxMinutes; minute += step) {
            buckets.push({
                minute: minute,
                start: zonedFromMinutes(
                    parts.year, parts.month, parts.day, minute, zone),
                end: zonedFromMinutes(
                    parts.year, parts.month, parts.day, minute + step, zone),
            });
        }
        return buckets;
    }

    function rememberRun(byPool, pool, event) {
        var perRun = event.pools[pool];
        if (!perRun) {
            return;
        }
        var byDag = byPool[pool];
        if (!byDag) {
            byDag = {};
            byPool[pool] = byDag;
        }
        var item = byDag[event.dagId];
        if (!item) {
            byDag[event.dagId] = {
                runs: 1,
                perRun: perRun,
                color: event.color,
                maxRuns: event.maxRuns,
            };
            return;
        }
        item.runs += 1;
        if (event.color) {
            item.color = event.color;
        }
    }

    function survey(events, columns, zone, minMinutes, maxMinutes, step) {
        var prepared = prepareEvents(events);
        var peaks = {};
        var rowsByPool = {};
        columns.forEach(function (column) {
            if (!column.parts) {
                return;
            }
            var next = nextDate(column.parts.year, column.parts.month, column.parts.day);
            var dayStart = zonedFromMinutes(
                column.parts.year, column.parts.month, column.parts.day, 0, zone);
            var dayEnd = zonedFromMinutes(next.year, next.month, next.day, 0, zone);
            var todays = prepared.filter(function (event) {
                return event.start < dayEnd && event.end > dayStart;
            });
            if (!todays.length) {
                return;
            }
            var buckets = dayBuckets(
                column.parts, zone, minMinutes, maxMinutes, step);
            buckets.forEach(function (bucket) {
                var byPool = {};
                todays.forEach(function (event) {
                    if (event.start >= bucket.end || event.end <= bucket.start) {
                        return;
                    }
                    Object.keys(event.pools).forEach(function (pool) {
                        rememberRun(byPool, pool, event);
                    });
                });
                Object.keys(byPool).forEach(function (pool) {
                    var folded = foldRuns(byPool[pool]);
                    if (folded.total <= 0) {
                        return;
                    }
                    if (folded.total > (peaks[pool] || 0)) {
                        peaks[pool] = folded.total;
                    }
                    if (!rowsByPool[pool]) {
                        rowsByPool[pool] = {};
                    }
                    if (!rowsByPool[pool][column.iso]) {
                        rowsByPool[pool][column.iso] = [];
                    }
                    rowsByPool[pool][column.iso].push({
                        minute: bucket.minute,
                        parts: folded.parts,
                        total: folded.total,
                    });
                });
            });
        });
        return { peaks: peaks, rowsByPool: rowsByPool };
    }

    function poolCatalog() {
        var byName = {};
        poolList.forEach(function (pool) {
            if (!pool || !pool.name) {
                return;
            }
            var slots = Number(pool.slots);
            byName[pool.name] = {
                name: pool.name,
                slots: isFinite(slots) && slots >= 0 ? Math.round(slots) : null,
            };
        });
        Object.keys(usageByDag).forEach(function (dagId) {
            var pools = usageByDag[dagId] && usageByDag[dagId].pools;
            if (!pools) {
                return;
            }
            Object.keys(pools).forEach(function (name) {
                if (!byName[name]) {
                    byName[name] = { name: name, slots: null };
                }
            });
        });
        return byName;
    }

    function usedPoolNames(events) {
        var names = {};
        (events || []).forEach(function (event) {
            var usage = usageByDag[eventDagId(event)];
            var pools = usage && usage.pools;
            if (!pools) {
                return;
            }
            Object.keys(pools).forEach(function (name) {
                if (asSlots(pools[name] && pools[name].slots) > 0) {
                    names[name] = true;
                }
            });
        });
        return names;
    }

    function pressure(peak, slots) {
        if (slots) {
            return peak / slots;
        }
        return peak ? 2 : 0;
    }

    function choosePool(pools) {
        if (!pools.length) {
            selectedPool = '';
            return;
        }
        var known = {};
        pools.forEach(function (pool) {
            known[pool.name] = true;
        });
        if (pinnedPool && known[pinnedPool]) {
            selectedPool = pinnedPool;
            return;
        }
        selectedPool = pools[0].name;
    }

    function ratioLabel(peak, slots) {
        if (slots === null || slots === undefined) {
            return String(peak || 0);
        }
        return (peak || 0) + ' / ' + slots;
    }

    function todayIso(zone) {
        var parts = partMap(new Date(), zone);
        return parts.year + '-' + parts.month + '-' + parts.day;
    }

    function todayLabel(zone) {
        try {
            return new Intl.DateTimeFormat('en-US', {
                timeZone: zone,
                weekday: 'short',
                month: 'short',
                day: 'numeric',
            }).format(new Date());
        } catch (e) {
            return todayIso(zone);
        }
    }

    function eventsOnDate(events, iso, zone) {
        var parts = dateParts(iso);
        if (!parts) {
            return [];
        }
        var next = nextDate(parts.year, parts.month, parts.day);
        var dayStart = zonedFromMinutes(parts.year, parts.month, parts.day, 0, zone);
        var dayEnd = zonedFromMinutes(next.year, next.month, next.day, 0, zone);
        return (events || []).filter(function (event) {
            var start = Date.parse(event.start);
            var end = Date.parse(event.end || event.start);
            return start < dayEnd && end > dayStart;
        });
    }

    function timeScroller(root) {
        var slot = root.querySelector('.fc-timegrid-slot-lane');
        var node = slot ? slot.parentElement : null;
        while (node && node !== root) {
            if (node.classList && node.classList.contains('fc-scroller')) {
                return node;
            }
            node = node.parentElement;
        }
        return null;
    }

    function onScrollerScroll() {
        if (!canvasEl || !boundScroller) {
            return;
        }
        canvasEl.style.transform = 'translateY(' + (-boundScroller.scrollTop) + 'px)';
    }

    function bindScroll(scroller) {
        if (boundScroller === scroller) {
            return;
        }
        if (boundScroller) {
            boundScroller.removeEventListener('scroll', onScrollerScroll);
        }
        boundScroller = scroller;
        if (scroller) {
            scroller.addEventListener('scroll', onScrollerScroll);
        }
    }

    function syncCalendarSize() {
        if (boundCalendar && typeof boundCalendar.updateSize === 'function') {
            boundCalendar.updateSize();
        }
    }

    function ensurePanel() {
        var container = document.getElementById('calendar-container');
        if (!container) {
            return null;
        }
        if (!panelEl) {
            panelEl = document.createElement('aside');
            panelEl.id = 'calendar-slot-panel';
            panelEl.className = 'calendar-slot-panel';
            panelEl.setAttribute('aria-label', 'Today pool slots');

            headEl = document.createElement('div');
            headEl.className = 'calendar-slot-panel-head';
            var kicker = document.createElement('div');
            kicker.className = 'calendar-slot-panel-kicker';
            kicker.textContent = 'Today';
            dateEl = document.createElement('div');
            dateEl.className = 'calendar-slot-panel-date';
            headEl.appendChild(kicker);
            headEl.appendChild(dateEl);

            viewEl = document.createElement('div');
            viewEl.className = 'calendar-slot-panel-view';
            canvasEl = document.createElement('div');
            canvasEl.className = 'calendar-slot-panel-canvas';
            emptyEl = document.createElement('div');
            emptyEl.className = 'calendar-slot-panel-empty';
            emptyEl.hidden = true;
            viewEl.appendChild(canvasEl);
            viewEl.appendChild(emptyEl);
            panelEl.hidden = true;
            panelEl.appendChild(headEl);
            panelEl.appendChild(viewEl);
            container.appendChild(panelEl);
        }
        return panelEl;
    }

    function setPanelOpen(open) {
        var container = document.getElementById('calendar-container');
        var mode = open ? 'open' : 'closed';
        if (!container) {
            return true;
        }
        if (open) {
            ensurePanel();
        }
        if (panelMode === mode) {
            if (panelEl) {
                panelEl.hidden = !open;
            }
            container.classList.toggle('calendar-with-slots', open);
            return true;
        }
        panelMode = mode;
        if (open) {
            ensurePanel();
            panelEl.hidden = false;
            container.classList.add('calendar-with-slots');
        } else if (panelEl) {
            panelEl.hidden = true;
            container.classList.remove('calendar-with-slots');
            if (canvasEl) {
                canvasEl.textContent = '';
            }
        }
        syncCalendarSize();
        return false;
    }

    function ensureBar() {
        var panel = ensurePanel();
        if (!panel || !headEl) {
            return null;
        }
        if (!barEl) {
            barEl = document.createElement('div');
            barEl.id = 'calendar-slot-bar';
            barEl.className = 'calendar-slot-bar';
            barEl.hidden = true;
            barEl.setAttribute('role', 'group');
            barEl.setAttribute('aria-label', 'Pool slots');
        }
        if (barEl.parentNode !== headEl) {
            headEl.appendChild(barEl);
        }
        return barEl;
    }

    function watchCalendarBox(root) {
        if (!root || typeof ResizeObserver !== 'function') {
            return;
        }
        if (!sizeObserver) {
            sizeObserver = new ResizeObserver(function () {
                scheduleRefresh();
            });
            sizeObserver.observe(root);
        }
        var scroller = timeScroller(root);
        if (scroller && scroller !== observedScroller) {
            if (observedScroller) {
                sizeObserver.unobserve(observedScroller);
            }
            sizeObserver.observe(scroller);
            observedScroller = scroller;
        }
    }

    function alignPanel(root) {
        var scroller = timeScroller(root);
        var container = document.getElementById('calendar-container');
        if (!panelEl || !headEl || !viewEl || !canvasEl || !scroller || !container) {
            return false;
        }
        bindScroll(scroller);
        var top = scroller.getBoundingClientRect().top - panelEl.getBoundingClientRect().top;
        if (top < 0) {
            top = 0;
        }
        headEl.style.height = Math.max(0, top - 6) + 'px';
        viewEl.style.top = top + 'px';
        viewEl.style.height = scroller.clientHeight + 'px';
        canvasEl.style.height = scroller.scrollHeight + 'px';
        canvasEl.style.transform = 'translateY(' + (-scroller.scrollTop) + 'px)';
        return scroller.clientHeight > 0;
    }

    function menuPools(pools) {
        var ordered = pools.slice();
        var defaultIndex = -1;
        ordered.forEach(function (pool, index) {
            if (pool.name === DEFAULT_POOL) {
                defaultIndex = index;
            }
        });
        if (defaultIndex > 0) {
            ordered.unshift(ordered.splice(defaultIndex, 1)[0]);
        }
        return ordered;
    }

    function renderChips(pools) {
        var bar = ensureBar();
        if (!bar) {
            return;
        }
        if (!pools.length) {
            bar.hidden = true;
            bar.textContent = '';
            chipSig = '';
            return;
        }
        bar.hidden = false;
        var menu = menuPools(pools);
        var sig = selectedPool;
        menu.forEach(function (pool) {
            sig += '|' + pool.name + ':' + pool.peak + ':' + pool.slots;
        });
        if (sig === chipSig && bar.querySelector('select')) {
            return;
        }
        chipSig = sig;
        bar.textContent = '';

        var select = document.createElement('select');
        select.className = 'calendar-slot-pool';
        select.setAttribute('aria-label', 'Pool');
        var current = null;
        menu.forEach(function (pool) {
            var option = document.createElement('option');
            var optionOver = pool.slots !== null && pool.peak > pool.slots;
            option.value = pool.name;
            option.textContent = pool.name + '  ·  ' + ratioLabel(pool.peak, pool.slots);
            option.classList.toggle('is-over', optionOver);
            if (pool.name === selectedPool) {
                option.selected = true;
                current = pool;
            }
            select.appendChild(option);
        });
        var over = current && current.slots !== null && current.peak > current.slots;
        select.classList.toggle('is-over', !!over);
        var ratio = current ? ratioLabel(current.peak, current.slots) : '';
        select.title = 'The bar is filled against the pool size. ' + ratio + ' is today\'s busiest quarter.';
        select.addEventListener('change', function () {
            var name = select.value;
            if (!name || (pinnedPool === name && selectedPool === name)) {
                return;
            }
            pinnedPool = name;
            selectedPool = name;
            writeStorage(STORAGE_KEY, name);
            chipSig = '';
            refresh();
        });
        bar.appendChild(select);
    }

    function clearRails(root) {
        var nodes = root.querySelectorAll('.calendar-slot-rail');
        for (var i = 0; i < nodes.length; i++) {
            if (nodes[i].parentNode) {
                nodes[i].parentNode.removeChild(nodes[i]);
            }
        }
    }

    function slotOffsets(root) {
        var lanes = root.querySelectorAll('.fc-timegrid-slot-lane');
        var tops = [];
        var pitch = 0;
        if (!lanes.length) {
            return { tops: tops, pitch: 0 };
        }
        var origin = lanes[0].getBoundingClientRect().top;
        var index;
        for (index = 0; index < lanes.length; index++) {
            tops.push(lanes[index].getBoundingClientRect().top - origin);
        }
        if (tops.length > 1) {
            pitch = tops[1] - tops[0];
        } else {
            pitch = lanes[0].getBoundingClientRect().height;
        }
        return { tops: tops, pitch: pitch };
    }

    function lineTop(offsets, index) {
        if (index >= 0 && index < offsets.tops.length) {
            return offsets.tops[index];
        }
        var lastIndex = offsets.tops.length - 1;
        var last = lastIndex >= 0 ? offsets.tops[lastIndex] : 0;
        return last + (index - lastIndex) * (offsets.pitch || 0);
    }

    function clockLabel(ms, timeZone) {
        var parts = partMap(new Date(ms), timeZone);
        return parts.hour + ':' + parts.minute;
    }

    function rowSummary(clock, total, capacity, parts) {
        var capacityText = capacity === null ? String(total) : total + ' / ' + capacity;
        var lines = [clock + ' · ' + capacityText + ' slots'];
        parts.forEach(function (part) {
            var noun = part.slots === 1 ? 'slot' : 'slots';
            lines.push(part.dagId + ' · ' + part.slots + ' ' + noun);
        });
        return lines.join('\n');
    }

    function mergeColors(parts) {
        var byColor = {};
        var order = [];
        (parts || []).forEach(function (part) {
            var color = part.color || DEFAULT_COLOR;
            if (!byColor[color]) {
                byColor[color] = { color: color, slots: 0 };
                order.push(color);
            }
            byColor[color].slots += part.slots;
        });
        return order.map(function (color) {
            return byColor[color];
        });
    }

    function paintGrid(root, step, minMinutes, maxMinutes) {
        var offsets = slotOffsets(root);
        if (!canvasEl || offsets.pitch <= 0 || step <= 0) {
            return offsets;
        }
        var grid = document.createElement('div');
        grid.className = 'calendar-slot-grid';
        grid.setAttribute('aria-hidden', 'true');
        var minute;
        for (minute = minMinutes; minute < maxMinutes; minute += step) {
            var line = document.createElement('div');
            line.className = 'calendar-slot-gridline';
            if (minute % 30 === 0) {
                line.classList.add('is-half');
            }
            var index = Math.round((minute - minMinutes) / step);
            line.style.top = lineTop(offsets, index) + 'px';
            grid.appendChild(line);
        }
        canvasEl.appendChild(grid);
        return offsets;
    }

    function paintToday(root, column, rows, scale, capacity, zone, step, minMinutes, maxMinutes) {
        clearRails(root);
        if (!alignPanel(root)) {
            return false;
        }
        if (!canvasEl || slotOffsets(root).pitch <= 0) {
            return false;
        }
        canvasEl.textContent = '';
        if (dateEl) {
            dateEl.textContent = todayLabel(zone);
        }
        var inView = !!(column && column.parts);
        var offsets = inView ? paintGrid(root, step, minMinutes, maxMinutes) : null;
        if (!inView || !rows || !rows.length) {
            if (emptyEl) {
                emptyEl.hidden = false;
                emptyEl.textContent = inView
                    ? 'No slots scheduled today.'
                    : 'Today is outside this range.';
            }
            return true;
        }
        if (emptyEl) {
            emptyEl.hidden = true;
        }
        var peak = 0;
        rows.forEach(function (row) {
            if (row.total > peak) {
                peak = row.total;
            }
        });
        var capacityText = capacity === null ? String(peak) : peak + ' / ' + capacity;
        canvasEl.setAttribute('role', 'img');
        canvasEl.setAttribute(
            'aria-label',
            selectedPool + ' today, peak ' + capacityText + ' slots'
        );

        rows.forEach(function (row) {
            var index = Math.round((row.minute - minMinutes) / step);
            var top = lineTop(offsets, index);
            var box = document.createElement('div');
            box.className = 'calendar-slot-row';
            if (capacity !== null && row.total > capacity) {
                box.classList.add('is-over');
            }
            box.style.top = top + 'px';
            box.style.height = Math.max(lineTop(offsets, index + 1) - top, 4) + 'px';

            var meter = document.createElement('div');
            meter.className = 'calendar-slot-meter';
            var track = document.createElement('div');
            track.className = 'calendar-slot-track';
            var used = scale > 0 ? row.total / scale : 1;
            if (used < 0) {
                used = 0;
            } else if (used > 1) {
                used = 1;
            }
            track.style.width = (used * 100) + '%';
            var clock = clockLabel(
                zonedFromMinutes(
                    column.parts.year, column.parts.month, column.parts.day,
                    row.minute, zone
                ),
                zone
            );
            box.title = rowSummary(clock, row.total, capacity, row.parts);
            track.title = box.title;
            mergeColors(row.parts).forEach(function (part) {
                var seg = document.createElement('span');
                seg.className = 'calendar-slot-seg';
                seg.style.flex = part.slots + ' 1 0';
                seg.style.backgroundColor = part.color;
                track.appendChild(seg);
            });
            meter.appendChild(track);
            if (capacity > 0 && row.total > capacity && scale > 0) {
                var capAt = capacity / scale;
                if (capAt < 0) {
                    capAt = 0;
                } else if (capAt > 1) {
                    capAt = 1;
                }
                var past = used - capAt;
                if (past < 0) {
                    past = 0;
                }
                var wash = document.createElement('div');
                wash.className = 'calendar-slot-overflow';
                wash.style.left = (capAt * 100) + '%';
                wash.style.width = (past * 100) + '%';
                var mark = document.createElement('div');
                mark.className = 'calendar-slot-line';
                mark.style.left = (capAt * 100) + '%';
                mark.title = capacity + ' slots';
                meter.appendChild(wash);
                meter.appendChild(mark);
            }
            box.appendChild(meter);

            var count = document.createElement('span');
            count.className = 'calendar-slot-count';
            count.textContent = String(row.total);
            box.appendChild(count);
            canvasEl.appendChild(box);
        });
        return true;
    }

    function refresh() {
        if (!boundCalendar) {
            return;
        }
        var root = document.getElementById('calendar');
        if (!root) {
            return;
        }
        watchCalendarBox(root);
        clearRails(root);
        var type = viewType();
        var timeGrid = !!TIME_VIEWS[type];
        if (!timeGrid) {
            if (!setPanelOpen(false)) {
                requestAnimationFrame(refresh);
            }
            layoutRetries = 0;
            return;
        }
        if (!setPanelOpen(true)) {
            requestAnimationFrame(refresh);
            return;
        }

        var zone = zoneName();
        var today = todayIso(zone);
        var events = eventsOnDate(visibleEvents(), today, zone);
        var names = usedPoolNames(events);
        var catalog = poolCatalog();
        var pools = Object.keys(names).map(function (name) {
            return catalog[name] || { name: name, slots: null };
        });
        var step = optionMinutes(boundCalendar, 'slotDuration', '00:15:00') || 15;
        var minMinutes = optionMinutes(boundCalendar, 'slotMinTime', '00:00:00');
        var maxMinutes = optionMinutes(boundCalendar, 'slotMaxTime', '24:00:00');
        if (maxMinutes <= minMinutes) {
            maxMinutes = minMinutes + 24 * 60;
        }
        var columns = columnEntries(root, true);
        var todayColumn = null;
        columns.forEach(function (column) {
            if (column.iso === today) {
                todayColumn = column;
            }
        });
        var result = survey(
            events,
            todayColumn ? [todayColumn] : [],
            zone,
            minMinutes,
            maxMinutes,
            step
        );
        pools.forEach(function (pool) {
            pool.peak = result.peaks[pool.name] || 0;
        });
        pools.sort(function (a, b) {
            var diff = pressure(b.peak, b.slots) - pressure(a.peak, a.slots);
            if (diff) {
                return diff;
            }
            return a.name.localeCompare(b.name);
        });
        choosePool(pools);
        renderChips(pools);

        if (!selectedPool) {
            if (dateEl) {
                dateEl.textContent = todayLabel(zone);
            }
            if (emptyEl) {
                emptyEl.hidden = false;
                emptyEl.textContent = todayColumn
                    ? 'No slots scheduled today.'
                    : 'Today is outside this range.';
            }
            if (canvasEl) {
                canvasEl.textContent = '';
            }
            alignPanel(root);
            if (todayColumn) {
                paintGrid(root, step, minMinutes, maxMinutes);
            }
            layoutRetries = 0;
            return;
        }
        var selected = null;
        pools.forEach(function (pool) {
            if (pool.name === selectedPool) {
                selected = pool;
            }
        });
        var capacity = selected ? selected.slots : null;
        var peak = selected ? selected.peak : 0;
        // Full width is the pool size. 19 of 128 fills about 19/128 of the bar.
        // When the hour exceeds the pool, the scale grows so the overflow stays visible.
        var scale = capacity > 0 ? Math.max(peak, capacity) : Math.max(peak, 1);
        var rowsByDate = (result.rowsByPool && result.rowsByPool[selectedPool]) || {};
        var painted = paintToday(
            root,
            todayColumn,
            rowsByDate[today] || [],
            scale,
            capacity,
            zone,
            step,
            minMinutes,
            maxMinutes
        );
        if (!painted && layoutRetries < 4) {
            layoutRetries += 1;
            requestAnimationFrame(refresh);
            return;
        }
        layoutRetries = 0;
    }

    function scheduleRefresh() {
        if (scheduled) {
            return;
        }
        scheduled = true;
        requestAnimationFrame(function () {
            scheduled = false;
            refresh();
        });
    }

    function ingest(pools, usage) {
        if (Object.prototype.toString.call(pools) === '[object Array]' && pools.length) {
            poolList = pools;
        }
        if (usage && typeof usage === 'object') {
            Object.keys(usage).forEach(function (dagId) {
                usageByDag[dagId] = usage[dagId];
            });
        }
        scheduleRefresh();
    }

    function init(calendar) {
        boundCalendar = calendar;
        pinnedPool = readStorage(STORAGE_KEY);
        selectedPool = pinnedPool;
        ensureBar();
        if (calendar && typeof calendar.on === 'function') {
            calendar.on('datesSet', scheduleRefresh);
            calendar.on('eventsSet', scheduleRefresh);
        }
        window.addEventListener('resize', scheduleRefresh);
        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', scheduleRefresh);
        }
        scheduleRefresh();
    }

    global.AirflowCalendarSlots = {
        init: init,
        ingest: ingest,
        refresh: scheduleRefresh,
    };
}(window));
