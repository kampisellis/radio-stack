/* report.js — #report-modal controller matching POST /api/report strict JSON schema */

import { state, getCurrentStation, formatTrackShort, postReport } from './state.js';

export function initReportModal() {
  const modal = document.getElementById('report-modal');
  const activeTrackBox = document.getElementById('report-active-track');
  const reasonInputs = Array.from(document.querySelectorAll('input[name="report-reason"]'));
  const targetGroup = document.getElementById('report-target-group');
  const targetOptions = document.getElementById('report-target-options');
  const noteGroup = document.getElementById('report-note-group');
  const noteInput = document.getElementById('report-other-text');
  const noteCount = document.getElementById('report-note-count');
  const feedbackEl = document.getElementById('report-feedback');
  const cancelBtn = document.getElementById('report-cancel-btn');
  const submitBtn = document.getElementById('report-submit-btn');

  function showFeedback(text) {
    if (!feedbackEl) return;
    feedbackEl.textContent = text;
    feedbackEl.hidden = !text;
  }

  function selectedReason() {
    const checked = reasonInputs.find((r) => r.checked);
    return checked ? checked.value : '';
  }

  function selectedSuggestedStation() {
    const checked = targetOptions.querySelector('input[name="report-suggested"]:checked');
    return checked ? checked.value : '';
  }

  function syncFields() {
    const reason = selectedReason();
    targetGroup.hidden = reason !== 'wrong_station';
    noteGroup.hidden = reason !== 'offensive' && reason !== 'other';
    if (reason === 'other') {
      noteInput.placeholder = 'describe the issue (required, max 200 chars)...';
    } else if (reason === 'offensive') {
      noteInput.placeholder = 'optional details (max 200 chars)...';
    }
    showFeedback('');
  }

  function buildTargetOptions(currentSlug) {
    const frag = document.createDocumentFragment();
    for (const st of state.stations) {
      if (st.slug === currentSlug) continue;
      const label = document.createElement('label');
      label.className = 'report-target-label';

      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'report-suggested';
      radio.value = st.slug;

      const span = document.createElement('span');
      span.textContent = st.name;

      label.append(radio, span);
      frag.appendChild(label);
    }
    targetOptions.replaceChildren(frag);
  }

  function open() {
    const st = getCurrentStation();
    if (!st) return;

    const npText = formatTrackShort(st.now_playing) || 'No active track';
    activeTrackBox.textContent = `${npText}  @ ${st.name}`;

    reasonInputs.forEach((r) => {
      r.checked = false;
    });
    noteInput.value = '';
    noteCount.textContent = '0';
    buildTargetOptions(st.slug);
    syncFields();
    submitBtn.disabled = false;
    modal.hidden = false;
  }

  function close() {
    modal.hidden = true;
    showFeedback('');
  }

  reasonInputs.forEach((r) => {
    r.addEventListener('change', syncFields);
  });

  if (noteInput) {
    noteInput.addEventListener('input', () => {
      noteCount.textContent = String(noteInput.value.length);
    });
  }

  if (cancelBtn) {
    cancelBtn.addEventListener('click', close);
  }

  modal.addEventListener('click', (ev) => {
    if (ev.target === modal) close();
  });

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !modal.hidden) {
      close();
    }
  });

  if (submitBtn) {
    submitBtn.addEventListener('click', async () => {
      const st = getCurrentStation();
      if (!st) return;

      const reason = selectedReason();
      if (!reason) {
        showFeedback('Please select a report reason.');
        return;
      }

      const suggested = reason === 'wrong_station' ? selectedSuggestedStation() : '';
      const note = (noteInput.value || '').trim();

      if (reason === 'wrong_station' && !suggested) {
        showFeedback('Please pick the suggested station.');
        return;
      }
      if (reason === 'other' && note.length === 0) {
        showFeedback('Please provide a short note (1-200 characters).');
        return;
      }

      submitBtn.disabled = true;
      showFeedback('Sending report...');
      try {
        await postReport({
          station: st.slug,
          reason,
          suggested_station: suggested,
          note: reason === 'wrong_station' ? '' : note,
        });
        showFeedback('Report submitted. Thank you.');
        window.setTimeout(close, 1100);
      } catch (err) {
        showFeedback(err.message || 'Failed to submit report.');
        submitBtn.disabled = false;
      }
    });
  }

  return {
    open,
    close,
    isOpen: () => Boolean(modal && !modal.hidden),
  };
}
