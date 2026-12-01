// Find the nearest painted segment in CSS pixels and snap to a measured sample.
export function nearestSample(traces, x, y, radius) {
  let hit = null, best = radius * radius;
  for (const {series,points} of traces) {
    for (let i = 0; i < points.length; i++) {
      const end = points[i];
      const start = end.linked ? points[i-1] : end;
      const dx = end.x - start.x, dy = end.y - start.y;
      const length = dx*dx + dy*dy;
      const t = length ? Math.max(0,Math.min(1,((x-start.x)*dx + (y-start.y)*dy)/length)) : 0;
      const distance = (x-start.x-t*dx)**2 + (y-start.y-t*dy)**2;
      if (distance > best || (hit && distance === best)) continue;
      best = distance;
      hit = {series, sample:t < 0.5 ? start : end};
    }
  }
  return hit;
}

export function chartInspector(tip, marker, stamp) {
  const name = tip.querySelector('strong'), value = tip.querySelector('output');
  const when = tip.querySelector('time'), description = tip.querySelector('span');
  let owner;
  function hide() {
    owner?.removeAttribute('aria-describedby');
    owner = null;
    tip.hidden = true;
    marker.hidden = true;
  }
  function show(canvas, x, y, hit, gap) {
    if (owner !== canvas) {
      owner?.removeAttribute('aria-describedby');
      owner = canvas;
      owner.setAttribute('aria-describedby',tip.id);
    }
    const rect = canvas.getBoundingClientRect();
    const color = hit?.series.color ?? '#bbb';
    tip.style.setProperty('--series',color);
    name.textContent = hit?.series.label ?? 'Missing data';
    value.textContent = hit ? hit.series.format(hit.sample.point) : '';
    when.textContent = hit ? stamp(hit.sample.point.at) : stamp(gap[0])+' – '+stamp(gap[1]);
    description.textContent = hit?.series.meaning ?? 'No sample for this interval.';
    marker.hidden = !hit;
    if (hit) {
      marker.style.left = (rect.left+hit.sample.x)+'px';
      marker.style.top = (rect.top+hit.sample.y)+'px';
      marker.style.borderColor = color;
    }
    tip.hidden = false;
    const width = tip.offsetWidth, height = tip.offsetHeight;
    const px = rect.left + x, py = rect.top + y;
    tip.style.left = Math.max(4,Math.min(innerWidth-width-4,px+width+14<innerWidth ? px+12 : px-width-12))+'px';
    tip.style.top = Math.max(4,Math.min(innerHeight-height-4,py-height-10>=4 ? py-height-10 : py+12))+'px';
  }
  function bind(canvas,traces,intervals,atX) {
    canvas.onpointermove = event => {
      const rect = canvas.getBoundingClientRect();
      const x = event.clientX-rect.left, y = event.clientY-rect.top;
      const at = atX(x);
      const gap = intervals.find(([a,b])=>a<=at && at<b);
      const hit = gap ? null : nearestSample(traces,x,y,event.pointerType === 'touch' ? 18 : 10);
      if (gap || hit) show(canvas,x,y,hit,gap);
      else hide();
    };
    canvas.onpointerleave = canvas.onpointercancel = canvas.onblur = hide;
    let index = -1, seriesIndex = 0;
    canvas.onkeydown = event => {
      if (event.key === 'Escape') return hide();
      if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const available = traces.filter(trace=>trace.points.length);
      if (!available.length) return hide();
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        seriesIndex = (seriesIndex+1)%available.length;
      }
      const {series,points} = available[seriesIndex];
      if (index < 0) index = points.length-1;
      else if (event.key === 'ArrowLeft') index--;
      else if (event.key === 'ArrowRight') index++;
      index = Math.max(0,Math.min(index,points.length-1));
      const sample = points[index];
      show(canvas,sample.x,sample.y,{series,sample});
    };
  }
  document.addEventListener('scroll',hide,true);
  document.addEventListener('keydown',event=>{if (event.key === 'Escape') hide();});
  return {bind,hide};
}
