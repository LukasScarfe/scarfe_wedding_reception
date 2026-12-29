/* ══════════════════════════════════════════════════════════════
   RSVP flow.

   Three steps, one page: look a household up by name, show its
   guests so each can be marked attending or not, submit. Looking
   the household up again brings its reply back to be changed.
   The API (worker/) is the only thing that can tell whether a
   household has already replied — this script just renders what
   it says.
   ══════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  // ✏️ EDIT after deploying the worker, if you used a different
  // custom domain than the one in worker/wrangler.toml.
  var API_BASE = 'https://rsvp-api.lukasscarfe.com';

  var stepLookup = document.getElementById('step-lookup');
  var stepReply  = document.getElementById('step-reply');
  var stepDone   = document.getElementById('step-done');

  var lookupForm   = document.getElementById('lookup-form');
  var lookupStatus = document.getElementById('lookup-status');
  var lookupSubmit = document.getElementById('lookup-submit');

  var replyForm    = document.getElementById('reply-form');
  var replyIntro   = document.getElementById('reply-intro');
  var replyGuests  = document.getElementById('reply-guests');
  var replyStatus  = document.getElementById('reply-status');
  var replySubmit  = document.getElementById('reply-submit');

  var doneMessage  = document.getElementById('done-message');

  var invite = null; // { id, guests: [name, ...], plusOnes: [bool, ...], response, firstName, lastName }

  // A Turnstile token only works once, so each form has its own check.
  var TURNSTILE_PLACEHOLDER = 'YOUR_TURNSTILE_SITE_KEY';
  var lookupCheck = makeCheck(document.getElementById('lookup-turnstile'));
  var replyCheck  = makeCheck(document.getElementById('reply-turnstile'));

  lookupCheck.show();

  lookupForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var firstName = document.getElementById('first-name').value;
    var lastName  = document.getElementById('last-name').value;

    setStatus(lookupStatus, '');
    setBusy(lookupSubmit, true, 'Searching…');

    apiPost('/lookup', {
      firstName: firstName,
      lastName: lastName,
      turnstileToken: lookupCheck.token(),
    }).then(function (data) {
      setBusy(lookupSubmit, false, 'Find My Invitation');
      lookupCheck.reset();

      if (!data.found) {
        setStatus(lookupStatus, data.message || "We couldn't find that invitation.", true);
        return;
      }
      invite = { id: data.id, guests: data.guests, plusOnes: data.plusOnes || [], response: data.response || null, firstName: firstName, lastName: lastName };

      showReplyForm();
    }).catch(function (err) {
      setBusy(lookupSubmit, false, 'Find My Invitation');
      lookupCheck.reset();
      setStatus(lookupStatus, err.message, true);
    });
  });

  replyForm.addEventListener('submit', function (e) {
    e.preventDefault();
    if (!invite) return;

    var guests = invite.guests.map(function (name, i) {
      var attendingInput = replyForm.querySelector('input[name="attending-' + i + '"]:checked');
      var dietaryInput = document.getElementById('dietary-' + i);
      var plusOneInput = document.getElementById('plus-one-' + i);
      return {
        plusOneName: plusOneInput ? plusOneInput.value : undefined,
        attending: !!attendingInput && attendingInput.value === 'yes',
        dietary: dietaryInput ? dietaryInput.value : '',
      };
    });

    setStatus(replyStatus, '');
    setBusy(replySubmit, true, 'Sending…');

    apiPost('/rsvp', {
      id: invite.id,
      firstName: invite.firstName,
      lastName: invite.lastName,
      guests: guests,
      message: document.getElementById('message').value,
      turnstileToken: replyCheck.token(),
    }).then(function (data) {
      showDone(data.updated
        ? 'Your changes have been saved.'
        : 'Your RSVP has been received. We can’t wait to celebrate with you.');
    }).catch(function (err) {
      setBusy(replySubmit, false, sendLabel());
      replyCheck.reset();
      setStatus(replyStatus, err.message, true);
    });
  });

  function sendLabel() {
    return invite.response ? 'Update RSVP' : 'Send RSVP';
  }

  function showReplyForm() {
    replyIntro.textContent = invite.response
      ? "You've already replied. Change anything you like below, then send it again."
      : invite.guests.length === 1
      ? "We're delighted to invite " + invite.guests[0] + '.'
      : "We're delighted to invite " + invite.guests.join(', ') + '.';

    replyGuests.innerHTML = '';
    invite.guests.forEach(function (name, i) {
      var wrap = document.createElement('fieldset');
      wrap.className = 'field rsvp-guest';

      var legend = document.createElement('legend');
      legend.textContent = name;
      wrap.appendChild(legend);

      var choices = document.createElement('div');
      choices.className = 'rsvp-choices';
      choices.innerHTML =
        '<label class="rsvp-choice">' +
          '<input type="radio" name="attending-' + i + '" value="yes" required /> Joyfully accepts' +
        '</label>' +
        '<label class="rsvp-choice">' +
          '<input type="radio" name="attending-' + i + '" value="no" /> Regretfully declines' +
        '</label>';
      wrap.appendChild(choices);

      if (invite.plusOnes[i]) {
        var plusOneLabel = document.createElement('label');
        plusOneLabel.setAttribute('for', 'plus-one-' + i);
        plusOneLabel.className = 'rsvp-dietary-label';
        plusOneLabel.textContent = "Your guest's name";
        wrap.appendChild(plusOneLabel);

        var plusOneInput = document.createElement('input');
        plusOneInput.type = 'text';
        plusOneInput.id = 'plus-one-' + i;
        plusOneInput.className = 'rsvp-plus-one';
        plusOneInput.maxLength = 80; // same limit as the worker
        plusOneInput.autocomplete = 'off';
        wrap.appendChild(plusOneInput);
      }

      var dietaryLabel = document.createElement('label');
      dietaryLabel.setAttribute('for', 'dietary-' + i);
      dietaryLabel.className = 'rsvp-dietary-label';
      dietaryLabel.textContent = 'Dietary restrictions or allergies (optional)';
      wrap.appendChild(dietaryLabel);

      var dietaryInput = document.createElement('textarea');
      dietaryInput.rows = 2;
      dietaryInput.id = 'dietary-' + i;
      dietaryInput.maxLength = 300; // same limit as the worker
      wrap.appendChild(dietaryInput);

      replyGuests.appendChild(wrap);
    });

    if (invite.response) fillReply(invite.response);
    replySubmit.textContent = sendLabel();

    stepLookup.hidden = true;
    stepReply.hidden = false;
    replyCheck.show();
    stepReply.focus && stepReply.focus();
  }

  function fillReply(response) {
    response.guests.forEach(function (g, i) {
      if (!g) return; // added to the invitation since they replied
      replyForm.querySelector('input[name="attending-' + i + '"][value="' + (g.attending ? 'yes' : 'no') + '"]').checked = true;
      document.getElementById('dietary-' + i).value = g.dietary || '';
      var plusOneInput = document.getElementById('plus-one-' + i);
      if (plusOneInput) plusOneInput.value = g.plusOneName || '';
    });
    document.getElementById('message').value = response.message || '';
  }

  function showDone(message) {
    doneMessage.textContent = message;
    stepLookup.hidden = true;
    stepReply.hidden = true;
    stepDone.hidden = false;
  }

  /* ─────────────── helpers ─────────────── */

  function apiPost(path, payload) {
    return fetch(API_BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data.error || 'Something went wrong.');
        return data;
      });
    }).catch(function (err) {
      if (err instanceof TypeError) throw new Error('Could not reach the RSVP service. Please check your connection and try again.');
      throw err;
    });
  }

  function setStatus(el, message, isError) {
    el.textContent = message || '';
    el.classList.toggle('rsvp-status--error', !!isError);
  }

  function setBusy(button, busy, label) {
    button.disabled = busy;
    button.textContent = label;
  }

  /* One Turnstile widget. With no site key set, the element is removed
     and every method quietly does nothing. */
  function makeCheck(el) {
    var widgetId;
    var configured = el.getAttribute('data-sitekey') !== TURNSTILE_PLACEHOLDER;
    if (!configured) el.remove();

    return {
      show: function () {
        if (!configured) return;
        loadTurnstile(function () {
          if (widgetId !== undefined || !el.isConnected) return;
          widgetId = window.turnstile.render(el, {
            sitekey: el.getAttribute('data-sitekey'),
            theme: el.getAttribute('data-theme'),
          });
        });
      },
      token: function () {
        return widgetId === undefined ? undefined : window.turnstile.getResponse(widgetId);
      },
      reset: function () {
        if (widgetId !== undefined) window.turnstile.reset(widgetId);
      },
    };
  }

  // This script runs again on every page turn back to the RSVP page, so
  // reuse the Turnstile script if it is already there.
  function loadTurnstile(ready) {
    if (window.turnstile) { ready(); return; }
    var script = document.getElementById('turnstile-api');
    if (!script) {
      script = document.createElement('script');
      script.id = 'turnstile-api';
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      document.head.appendChild(script);
    }
    script.addEventListener('load', ready);
  }
})();
