if (!customElements.get('audio-keepsake-cart-panel')) {
  class AudioKeepsakeCartPanel extends HTMLElement {
    static updateCheckoutState() {
      const panels = Array.from(document.querySelectorAll('audio-keepsake-cart-panel'));
      const isBusy = panels.some((panel) => panel.isSaving || panel.isUploading || panel.isRecording);
      const hasIncomplete = panels.some((panel) => {
        if (typeof panel.isPersistedComplete !== 'function') return false;
        return !panel.isPersistedComplete();
      });

      const checkoutButton = document.getElementById('checkout');
      if (checkoutButton) {
        const cartEmpty = checkoutButton.dataset.cartEmpty === 'true';
        const locked = cartEmpty || isBusy;
        checkoutButton.disabled = locked;
        checkoutButton.setAttribute('aria-disabled', String(locked));
      }

      document.querySelectorAll('[data-audio-checkout-note]').forEach((note) => {
        note.hidden = !hasIncomplete;
      });
    }

    constructor() {
      super();
      this.handleInput = this.handleInput.bind(this);
      this.handleSave = this.handleSave.bind(this);
      this.handleDocumentClick = this.handleDocumentClick.bind(this);
      this.handleCheckoutClick = this.handleCheckoutClick.bind(this);
      this.startRecording = this.startRecording.bind(this);
      this.stopRecording = this.stopRecording.bind(this);
    }

    connectedCallback() {
      this.line = this.dataset.line;
      this.lineKey = this.dataset.lineKey || '';
      this.variantId = this.dataset.variantId || '';
      this.quantity = this.dataset.quantity || '1';
      this.mode = this.dataset.mode || '';
      this.isSaving = false;
      this.isUploading = false;

      this.needsFile = this.mode === 'voice' || this.mode === 'voice_music';
      this.needsBrief = this.mode === 'ai' || this.mode === 'voice_music';

      this.fileInput = this.querySelector('[data-file-input]');
      this.briefInput = this.querySelector('[data-brief-input]');
      this.notesInput = this.querySelector('[data-notes-input]');
      this.saveButton = this.querySelector('[data-save-button]');
      this.messageElement = this.querySelector('[data-form-message]');
      this.statusBadge = this.querySelector('[data-status-badge]');
      this.statusText = this.querySelector('[data-status-text]');
      this.savedFileState = this.querySelector('[data-file-saved-state]');
      this.uploadProgressEl = this.querySelector('[data-upload-progress]');
      this.uploadFillEl = this.querySelector('[data-upload-fill]');
      this.uploadLabelEl = this.querySelector('[data-upload-label]');

      this.existingProperties = this.parseProperties(this.dataset.existingProperties);
      this.existingFileValue = this.existingProperties['Fichier audio'] || '';
      this.existingBriefValue = this.existingProperties['Brief créatif'] || '';

      this.fileInput?.addEventListener('change', this.handleInput);
      this.briefInput?.addEventListener('input', this.handleInput);
      this.notesInput?.addEventListener('input', this.handleInput);
      this.saveButton?.addEventListener('click', this.handleSave);

      this.initBriefTemplatePicker();
      this.initRecorder();

      this.refreshUI();
      this.restoreFlashMessage();
      this.constructor.updateCheckoutState();
    }

    disconnectedCallback() {
      this.fileInput?.removeEventListener('change', this.handleInput);
      this.briefInput?.removeEventListener('input', this.handleInput);
      this.notesInput?.removeEventListener('input', this.handleInput);
      this.saveButton?.removeEventListener('click', this.handleSave);
      document.removeEventListener('click', this.handleDocumentClick);
      this.destroyRecorder();
    }

    // --- Microphone recording -------------------------------------------------

    initRecorder() {
      this.isRecording = false;
      this.recordedFile = null;
      this.recorder = this.querySelector('[data-recorder]');

      const isSupported = Boolean(
        window.isSecureContext && navigator.mediaDevices?.getUserMedia && window.MediaRecorder
      );
      if (!this.needsFile || !this.recorder || !isSupported) return;

      this.recordStartButton = this.querySelector('[data-record-start]');
      this.recordStartLabel = this.querySelector('[data-record-start-label]');
      this.recordStopButton = this.querySelector('[data-record-stop]');
      this.recordingLive = this.querySelector('[data-recording-live]');
      this.recordingTime = this.querySelector('[data-recording-time]');
      this.recordingPreview = this.querySelector('[data-recording-preview]');
      this.recordingAudio = this.querySelector('[data-recording-audio]');
      this.recordingHint = this.querySelector('[data-recording-hint]');
      this.recordingStatus = this.querySelector('[data-recording-status]');
      this.maxRecordingSeconds = parseInt(this.dataset.maxRecordingSeconds, 10) || 300;

      this.recordStartButton.addEventListener('click', this.startRecording);
      this.recordStopButton.addEventListener('click', this.stopRecording);
      document.addEventListener('click', this.handleCheckoutClick, true);
      this.recorder.hidden = false;

      // The cart re-renders on quantity changes: bring back a take that is not saved yet.
      const pending = this.constructor.pendingRecordings.get(this.lineKey);
      if (pending) this.setRecording(pending.file, pending.seconds);
    }

    destroyRecorder() {
      document.removeEventListener('click', this.handleCheckoutClick, true);
      this.isRecording = false;
      clearInterval(this.recordingTimer);
      if (this.mediaRecorder?.state === 'recording') {
        this.mediaRecorder.onstop = null;
        this.mediaRecorder.stop();
      }
      this.releaseMicrophone();
      this.revokePreview();
    }

    releaseMicrophone() {
      this.micStream?.getTracks().forEach((track) => track.stop());
      this.micStream = null;
    }

    revokePreview() {
      if (this.previewUrl) URL.revokeObjectURL(this.previewUrl);
      this.previewUrl = null;
    }

    getRecordingFormat() {
      // MP4/AAC first: it opens everywhere. Firefox and older Chrome fall back to WebM/Ogg.
      const formats = [
        { mimeType: 'audio/mp4;codecs=mp4a.40.2', extension: 'm4a' },
        { mimeType: 'audio/mp4', extension: 'm4a' },
        { mimeType: 'audio/webm;codecs=opus', extension: 'webm' },
        { mimeType: 'audio/ogg;codecs=opus', extension: 'ogg' },
      ];
      return formats.find((format) => MediaRecorder.isTypeSupported(format.mimeType));
    }

    async startRecording() {
      if (this.isRecording || this.isSaving || this.recordStartButton.disabled) return;

      this.hideMessage();
      this.recordingAudio.pause();
      this.recordStartButton.disabled = true;

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true },
        });
        this.micStream = stream;
        if (!this.isConnected || this.isSaving) {
          this.releaseMicrophone();
          return;
        }

        const format = this.getRecordingFormat();
        const chunks = [];
        const recorder = new MediaRecorder(stream, {
          ...(format ? { mimeType: format.mimeType } : {}),
          audioBitsPerSecond: 128000,
        });
        this.mediaRecorder = recorder;

        recorder.ondataavailable = (event) => {
          if (event.data?.size) chunks.push(event.data);
        };
        recorder.onstop = () => this.finishRecording(chunks, recorder.mimeType, format?.extension || 'webm');
        // Microphone unplugged or taken over by a phone call: keep what was captured.
        stream.getAudioTracks()[0]?.addEventListener('ended', this.stopRecording);

        recorder.start();
        this.recordingStartedAt = Date.now();
        this.isRecording = true;
        this.recordingTimer = setInterval(() => this.updateRecordingTime(), 100);

        this.updateRecordingTime();
        this.recordStartButton.hidden = true;
        this.recordingPreview.hidden = true;
        this.recordingLive.hidden = false;
        this.recordingStatus.textContent = 'Enregistrement en cours.';
        this.recordStopButton.focus();
      } catch (error) {
        console.error(error);
        this.releaseMicrophone();
        this.showMessage(this.getMicrophoneErrorMessage(error), 'error');
      } finally {
        this.recordStartButton.disabled = false;
        this.syncRecordingControls();
      }
    }

    getMicrophoneErrorMessage(error) {
      if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
        return this.dataset.micDeniedMessage;
      }
      if (error.name === 'NotFoundError') return this.dataset.micMissingMessage;
      return this.dataset.micErrorMessage;
    }

    updateRecordingTime() {
      const seconds = (Date.now() - this.recordingStartedAt) / 1000;
      this.recordingTime.textContent = `${this.formatTime(
        Math.min(seconds, this.maxRecordingSeconds)
      )} / ${this.formatTime(this.maxRecordingSeconds)}`;

      if (seconds >= this.maxRecordingSeconds) this.stopRecording();
    }

    stopRecording() {
      if (!this.isRecording) return;

      this.isRecording = false;
      clearInterval(this.recordingTimer);
      this.recordedSeconds = Math.min(
        (Date.now() - this.recordingStartedAt) / 1000,
        this.maxRecordingSeconds
      );
      // The recorder stops by itself when the microphone is lost.
      if (this.mediaRecorder?.state !== 'inactive') this.mediaRecorder.stop();
    }

    finishRecording(chunks, mimeType, extension) {
      // When the browser stopped the recorder itself, the timer is still running.
      this.stopRecording();
      this.releaseMicrophone();
      this.recordingLive.hidden = true;
      this.recordStartButton.hidden = false;

      const type = (mimeType || 'audio/webm').split(';')[0];
      const blob = new Blob(chunks, { type });

      if (!blob.size || this.recordedSeconds < 1) {
        // Keep the previous take, if there is one.
        this.recordingPreview.hidden = !this.recordedFile;
        this.recordingStatus.textContent = '';
        this.showMessage(this.dataset.recordingEmptyMessage, 'error');
        this.recordStartButton.focus();
      } else {
        const date = new Date().toISOString().slice(0, 10);
        const file = new File([blob], `message-vocal-${date}.${extension}`, { type });
        if (this.fileInput) this.fileInput.value = '';
        this.setRecording(file, this.recordedSeconds);
        this.recordingStatus.textContent = 'Enregistrement terminé. Vous pouvez l’écouter.';
        this.recordingAudio.focus();
      }

      this.syncRecordingControls();
    }

    setRecording(file, seconds) {
      this.recordedFile = file;
      this.recordedSeconds = seconds;
      this.constructor.pendingRecordings.set(this.lineKey, { file, seconds });

      this.revokePreview();
      this.previewUrl = URL.createObjectURL(file);
      this.recordingAudio.src = this.previewUrl;
      this.recordingPreview.hidden = false;
      this.recordStartLabel.textContent = 'Recommencer';
      this.recordingHint.hidden = true;
    }

    clearRecording() {
      this.constructor.pendingRecordings.delete(this.lineKey);
      if (!this.recordedFile) return;

      this.recordedFile = null;
      this.recordingAudio.pause();
      this.recordingAudio.removeAttribute('src');
      this.revokePreview();
      this.recordingPreview.hidden = true;
      this.recordStartLabel.textContent = 'Enregistrer avec mon micro';
      this.recordingHint.hidden = false;
    }

    syncRecordingControls() {
      if (this.fileInput) this.fileInput.disabled = this.isRecording;
      if (this.saveButton && !this.isSaving) this.saveButton.disabled = this.isRecording;
      this.refreshUI();
      this.constructor.updateCheckoutState();
    }

    // A take that was never attached would be lost at checkout.
    handleCheckoutClick(event) {
      if (!this.recordedFile || this.isSaving) return;
      if (!event.target.closest?.('#checkout')) return;

      event.preventDefault();
      event.stopImmediatePropagation();
      this.showMessage(this.dataset.recordingUnsavedMessage, 'error');
      this.saveButton?.focus({ preventScroll: true });
      this.messageElement?.scrollIntoView({ block: 'center' });
    }

    formatTime(totalSeconds) {
      const seconds = Math.floor(totalSeconds);
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    }

    getPendingFile() {
      return this.recordedFile || this.fileInput?.files?.[0] || null;
    }

    initBriefTemplatePicker() {
      this.briefTemplatePicker = this.querySelector('[data-brief-template-picker]');
      if (!this.briefTemplatePicker || !this.briefInput) return;

      const source = this.briefTemplatePicker.querySelector('[data-brief-template-data]');
      const categoryNodes = Array.from(
        source?.content?.querySelectorAll('[data-brief-template-category]') || []
      );

      this.briefTemplates = categoryNodes
        .map((categoryNode) => ({
          label: categoryNode.dataset.briefTemplateCategory || '',
          choices: Array.from(categoryNode.querySelectorAll('[data-brief-template-choice]'))
            .map((choiceNode) => choiceNode.textContent.trim())
            .filter(Boolean),
        }))
        .filter((category) => category.label && category.choices.length);

      if (!this.briefTemplates.length) return;

      this.briefTemplateState = { categoryIndex: 0, choiceIndex: 0 };
      this.briefCategoryButtons = Array.from(
        this.briefTemplatePicker.querySelectorAll('[data-brief-category-button]')
      );
      this.briefTemplateLabel = this.briefTemplatePicker.querySelector('[data-brief-template-label]');
      this.briefTemplateCounter = this.briefTemplatePicker.querySelector('[data-brief-template-counter]');
      this.briefTemplatePreview = this.briefTemplatePicker.querySelector('[data-brief-template-preview]');
      this.briefTemplateCard = this.briefTemplatePicker.querySelector('[data-brief-template-card]');
      this.briefTemplatePrev = this.briefTemplatePicker.querySelector('[data-brief-template-prev]');
      this.briefTemplateNext = this.briefTemplatePicker.querySelector('[data-brief-template-next]');
      this.briefTemplateApply = this.briefTemplatePicker.querySelector('[data-brief-template-apply]');

      this.briefCategoryButtons.forEach((button) => {
        button.addEventListener('click', () => {
          const index = parseInt(button.dataset.briefCategoryIndex, 10);
          this.selectBriefCategory(index);
        });
      });

      this.briefTemplatePrev?.addEventListener('click', () => this.changeBriefChoice(-1));
      this.briefTemplateNext?.addEventListener('click', () => this.changeBriefChoice(1));
      this.briefTemplateApply?.addEventListener('click', () => this.applyBriefTemplate());

      document.addEventListener('click', this.handleDocumentClick);
      this.hideBriefTemplateCard();
    }

    handleDocumentClick(event) {
      if (!this.briefTemplatePicker || this.briefTemplateCard?.hidden) return;
      if (this.briefTemplatePicker.contains(event.target)) return;

      this.hideBriefTemplateCard();
    }

    showBriefTemplateCard() {
      if (this.briefTemplateCard) {
        this.briefTemplateCard.hidden = false;
      }
    }

    hideBriefTemplateCard() {
      if (this.briefTemplateCard) {
        this.briefTemplateCard.hidden = true;
      }

      this.briefCategoryButtons?.forEach((button) => {
        button.classList.remove('is-active');
        button.setAttribute('aria-selected', 'false');
      });
    }

    selectBriefCategory(index) {
      if (!Number.isInteger(index) || !this.briefTemplates?.[index]) return;

      this.briefTemplateState = { categoryIndex: index, choiceIndex: 0 };
      this.showBriefTemplateCard();
      this.renderBriefTemplate();
    }

    changeBriefChoice(delta) {
      const category = this.briefTemplates?.[this.briefTemplateState?.categoryIndex];
      if (!category?.choices?.length) return;

      const nextIndex =
        (this.briefTemplateState.choiceIndex + delta + category.choices.length) % category.choices.length;
      this.briefTemplateState.choiceIndex = nextIndex;
      this.renderBriefTemplate();
    }

    getCurrentBriefTemplate() {
      const category = this.briefTemplates?.[this.briefTemplateState?.categoryIndex];
      if (!category?.choices?.length) return null;

      return {
        category,
        choice: category.choices[this.briefTemplateState.choiceIndex],
      };
    }

    renderBriefTemplate() {
      const current = this.getCurrentBriefTemplate();
      if (!current) return;

      this.setText(this.briefTemplateLabel, current.category.label);
      this.setText(
        this.briefTemplateCounter,
        `${this.briefTemplateState.choiceIndex + 1} / ${current.category.choices.length}`
      );
      this.setText(this.briefTemplatePreview, current.choice);

      this.briefCategoryButtons?.forEach((button) => {
        const isActive =
          parseInt(button.dataset.briefCategoryIndex, 10) === this.briefTemplateState.categoryIndex;
        button.classList.toggle('is-active', isActive);
        button.setAttribute('aria-selected', String(isActive));
      });
    }

    applyBriefTemplate() {
      const current = this.getCurrentBriefTemplate();
      if (!current?.choice || !this.briefInput) return;

      this.briefInput.value = current.choice;
      this.briefInput.dispatchEvent(new Event('input'));
      this.briefInput.focus();
    }

    parseProperties(rawValue) {
      try {
        const parsedValue = JSON.parse(rawValue || '{}') || {};
        return this.normalizeProperties(parsedValue);
      } catch (error) {
        console.error(error);
        return {};
      }
    }

    normalizeProperties(rawProperties) {
      const normalizedProperties = {};

      const appendEntry = (key, value) => {
        const normalizedKey = `${key || ''}`.trim();
        if (!normalizedKey || /^\d+$/.test(normalizedKey)) return;

        normalizedProperties[normalizedKey] =
          value === null || typeof value === 'undefined' ? '' : value;
      };

      if (Array.isArray(rawProperties)) {
        rawProperties.forEach((entry) => {
          if (!Array.isArray(entry) || entry.length < 2) return;
          appendEntry(entry[0], entry[1]);
        });

        return normalizedProperties;
      }

      if (rawProperties && typeof rawProperties === 'object') {
        Object.entries(rawProperties).forEach(([key, value]) => {
          appendEntry(key, value);
        });
      }

      return normalizedProperties;
    }

    handleInput(event) {
      // A chosen file replaces the recording; cancelling the file picker does not.
      if (event?.target === this.fileInput && this.fileInput.files.length) this.clearRecording();

      this.hideMessage();
      this.refreshUI();
      this.constructor.updateCheckoutState();
    }

    async handleSave() {
      const validationMessage = this.getValidationMessage();
      if (validationMessage) {
        this.showMessage(validationMessage, 'error');
        this.focusFirstInvalidField();
        return;
      }

      this.isSaving = true;
      this.isUploading = false;
      if (this.recordStartButton) this.recordStartButton.disabled = true;
      this.hideMessage();
      this.refreshUI();
      this.constructor.updateCheckoutState();

      if (this.saveButton) {
        this.saveButton.disabled = true;
        this.saveButton.textContent = 'Enregistrement...';
      }

      try {
        let fileUrl = this.existingFileValue;

        const pendingFile = this.getPendingFile();

        if (pendingFile) {
          this.isUploading = true;
          this.showUploadProgress();
          this.constructor.updateCheckoutState();

          if (this.saveButton) {
            this.saveButton.textContent = 'Envoi du fichier...';
          }

          fileUrl = await this.uploadAudioFile(pendingFile);

          this.isUploading = false;
          this.hideUploadProgress();

          if (this.saveButton) {
            this.saveButton.textContent = 'Enregistrement...';
          }
        }

        const properties = this.buildProperties(fileUrl);
        const finalState = await this.updateLineItem(properties);
        const itemKey = this.findItemKey(finalState, properties.__audio_keepsake_revision);

        this.constructor.flashMessage = {
          itemKey,
          type: 'success',
          text: this.dataset.successMessage,
        };
        this.clearRecording();

        this.renderSections(finalState);
      } catch (error) {
        console.error(error);
        this.isUploading = false;
        this.hideUploadProgress();
        this.showMessage(error.message || this.dataset.genericErrorMessage, 'error');
      } finally {
        this.isSaving = false;

        if (this.isConnected && this.saveButton) {
          this.saveButton.disabled = false;
        }
        if (this.recordStartButton) this.recordStartButton.disabled = false;

        this.refreshUI();
        this.constructor.updateCheckoutState();
      }
    }

    async uploadAudioFile(file) {
      const cloudName = this.dataset.cloudinaryCloudName;
      const uploadPreset = this.dataset.cloudinaryUploadPreset;

      if (!cloudName || !uploadPreset) {
        throw new Error(
          "Configuration d'upload manquante. Contactez le support pour finaliser votre commande."
        );
      }

      const maxSizeBytes = 100 * 1024 * 1024;
      if (file.size > maxSizeBytes) {
        throw new Error(this.dataset.uploadSizeErrorMessage);
      }

      const formData = new FormData();
      formData.append('file', file);
      formData.append('upload_preset', uploadPreset);

      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();

        xhr.upload.addEventListener('progress', (event) => {
          if (event.lengthComputable) {
            const percent = Math.round((event.loaded / event.total) * 100);
            this.updateUploadProgress(percent);
          }
        });

        xhr.addEventListener('load', () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              const data = JSON.parse(xhr.responseText);
              resolve(data.secure_url);
            } catch {
              reject(new Error(this.dataset.uploadErrorMessage));
            }
          } else {
            reject(new Error(this.dataset.uploadErrorMessage));
          }
        });

        xhr.addEventListener('error', () => {
          reject(new Error(this.dataset.uploadErrorMessage));
        });

        xhr.addEventListener('abort', () => {
          reject(new Error("L'envoi du fichier a été annulé."));
        });

        xhr.open('POST', `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/auto/upload`);
        xhr.send(formData);
      });
    }

    showUploadProgress() {
      if (this.uploadProgressEl) this.uploadProgressEl.hidden = false;
    }

    hideUploadProgress() {
      if (this.uploadProgressEl) this.uploadProgressEl.hidden = true;
      this.updateUploadProgress(0);
    }

    updateUploadProgress(percent) {
      if (this.uploadFillEl) {
        this.uploadFillEl.style.width = `${percent}%`;
      }
      if (this.uploadLabelEl) {
        this.uploadLabelEl.textContent = percent < 100 ? `Envoi : ${percent}%` : 'Traitement...';
      }
    }

    buildProperties(fileUrl) {
      const properties = { ...this.existingProperties };
      const managedKeys = [
        'Fichier audio',
        'Brief créatif',
        'Notes complémentaires',
        '_audio_mode',
        '__audio_keepsake_complete',
        '__audio_keepsake_revision',
      ];

      managedKeys.forEach((key) => {
        delete properties[key];
      });

      if (this.hasTextValue(this.briefInput)) {
        properties['Brief créatif'] = this.briefInput.value.trim();
      }

      if (this.hasTextValue(this.notesInput)) {
        properties['Notes complémentaires'] = this.notesInput.value.trim();
      }

      if (fileUrl) {
        properties['Fichier audio'] = fileUrl;
      }

      properties._audio_mode = this.mode;
      properties.__audio_keepsake_complete = this.hasCurrentRequiredData() ? 'Oui' : 'Non';
      properties.__audio_keepsake_revision = `${Date.now()}-${Math.round(Math.random() * 1000)}`;

      return properties;
    }

    async updateLineItem(properties) {
      if (!this.lineKey) {
        throw new Error(this.dataset.genericErrorMessage);
      }

      const safeProperties = {};
      Object.entries(properties).forEach(([key, value]) => {
        if (value !== null && typeof value !== 'undefined') {
          const normalized = value.toString().trim();
          if (normalized) safeProperties[key] = normalized;
        }
      });

      const body = JSON.stringify({
        id: this.lineKey,
        quantity: parseInt(this.quantity, 10),
        properties: safeProperties,
        sections: this.getSectionsToRender().map((section) => section.section),
        sections_url: window.location.pathname,
      });

      const response = await fetch(routes.cart_change_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body,
      });

      const finalState = await this.parseJsonResponse(response);

      if (!response.ok || finalState.errors) {
        const errMsg =
          typeof finalState.errors === 'string' ? finalState.errors : this.dataset.genericErrorMessage;
        throw new Error(errMsg);
      }

      return finalState;
    }

    async parseJsonResponse(response) {
      const responseText = await response.text();

      if (responseText.trimStart().startsWith('<')) {
        throw new Error(this.dataset.genericErrorMessage);
      }

      try {
        return responseText ? JSON.parse(responseText) : {};
      } catch (error) {
        console.error(error);
        throw new Error(this.dataset.genericErrorMessage);
      }
    }

    getSectionsToRender() {
      const sections = [];
      const mainCartItems = document.getElementById('main-cart-items');
      const mainCartFooter = document.getElementById('main-cart-footer');

      if (mainCartItems?.dataset.id) {
        sections.push({
          id: 'main-cart-items',
          section: mainCartItems.dataset.id,
          selector: '.js-contents',
        });
      }

      if (mainCartFooter?.dataset.id) {
        sections.push({
          id: 'main-cart-footer',
          section: mainCartFooter.dataset.id,
          selector: '.js-contents',
        });
      }

      sections.push(
        {
          id: 'cart-icon-bubble',
          section: 'cart-icon-bubble',
          selector: '.shopify-section',
        },
        {
          id: 'cart-live-region-text',
          section: 'cart-live-region-text',
          selector: '.shopify-section',
        }
      );

      return sections;
    }

    renderSections(parsedState) {
      this.getSectionsToRender().forEach((section) => {
        const targetContainer = document.getElementById(section.id);
        const sourceHtml = parsedState.sections?.[section.section];

        if (!targetContainer || !sourceHtml) return;

        const parsedDocument = new DOMParser().parseFromString(sourceHtml, 'text/html');
        const sourceElement = parsedDocument.querySelector(section.selector);
        const elementToReplace = targetContainer.querySelector(section.selector) || targetContainer;

        if (!sourceElement || !elementToReplace) return;

        elementToReplace.innerHTML = sourceElement.innerHTML;
      });
    }

    findItemKey(parsedState, revision) {
      const matchedItem = parsedState?.items?.find(
        (item) => item.properties?.__audio_keepsake_revision === revision
      );
      return matchedItem?.key || '';
    }

    restoreFlashMessage() {
      const message = this.constructor.flashMessage;
      if (!message) return;
      if (message.itemKey && message.itemKey !== this.lineKey) return;

      this.showMessage(message.text, message.type);
      this.constructor.flashMessage = null;
    }

    refreshUI() {
      this.updateStatus();
      this.updateSavedFileState();

      if (!this.saveButton) return;

      if (this.isUploading) {
        this.saveButton.textContent = 'Envoi du fichier...';
        return;
      }

      if (this.isSaving) {
        this.saveButton.textContent = 'Enregistrement...';
        return;
      }

      if (this.recordedFile) {
        this.saveButton.textContent = 'Valider mon message';
        return;
      }

      this.saveButton.textContent = this.isPersistedComplete() ? 'Mettre à jour' : 'Valider';
    }

    updateStatus() {
      if (!this.statusBadge) return;

      if (this.isPersistedComplete() && !this.recordedFile) {
        this.statusBadge.textContent = 'Prêt pour la suite';
      } else if (this.hasCurrentRequiredData()) {
        this.statusBadge.textContent = 'Prêt à valider';
      } else {
        this.statusBadge.textContent = 'À compléter';
      }
    }

    updateSavedFileState() {
      const triggerLabel = this.querySelector('[data-file-trigger-label]');
      const triggerEl = this.querySelector('[data-file-trigger]');
      const pendingFile = this.fileInput?.files?.[0];

      if (triggerLabel) {
        if (pendingFile) {
          triggerLabel.textContent = pendingFile.name;
        } else if (this.existingFileValue) {
          triggerLabel.textContent = 'Remplacer le fichier';
        } else {
          triggerLabel.textContent = 'Choisir un fichier audio';
        }
      }

      if (triggerEl) {
        triggerEl.classList.toggle('is-filled', Boolean(pendingFile || this.existingFileValue));
      }

      if (!this.savedFileState) return;

      if (this.recordedFile) {
        this.savedFileState.innerHTML = `
          <span class="audio-keepsake-cart__saved-label">Message prêt (${this.formatTime(this.recordedSeconds)})</span>
          <span>Écoutez-le, puis validez-le pour le joindre à votre commande.</span>
        `;
        return;
      }

      if (pendingFile) {
        this.savedFileState.innerHTML = `
          <span class="audio-keepsake-cart__saved-label">Nouveau fichier prêt</span>
          <span>${this.escapeHtml(pendingFile.name)}</span>
        `;
        return;
      }

      if (this.existingFileValue) {
        const isUrl =
          this.existingFileValue.startsWith('https://') || this.existingFileValue.startsWith('http://');
        const fileName = isUrl
          ? this.existingFileValue.split('/').pop().split('?')[0]
          : this.existingFileValue;

        if (isUrl) {
          this.savedFileState.innerHTML = `
            <span class="audio-keepsake-cart__saved-label">Fichier enregistré</span>
            <a href="${this.escapeHtml(this.existingFileValue)}" class="link" target="_blank" rel="noopener">${this.escapeHtml(fileName)}</a>
          `;
        } else {
          this.savedFileState.innerHTML = `
            <span class="audio-keepsake-cart__saved-label">Fichier enregistré</span>
            <span>${this.escapeHtml(this.existingFileValue)}</span>
          `;
        }
        return;
      }

      this.savedFileState.innerHTML =
        '<span class="audio-keepsake-cart__saved-label">Aucun fichier enregistré pour le moment</span>';
    }

    isPersistedComplete() {
      return this.dataset.complete === 'true';
    }

    hasCurrentRequiredData() {
      const hasFile = !this.needsFile || Boolean(this.getPendingFile() || this.existingFileValue);
      const hasBrief = !this.needsBrief || Boolean(this.briefInput?.value?.trim() || this.existingBriefValue);
      return hasFile && hasBrief;
    }

    hasTextValue(input) {
      return Boolean(input?.value && input.value.trim());
    }

    getValidationMessage() {
      if (this.needsFile && !this.getPendingFile() && !this.existingFileValue) {
        return this.dataset.requiredFileMessage;
      }

      if (this.needsBrief && !this.briefInput?.value?.trim() && !this.existingBriefValue) {
        return this.dataset.requiredBriefMessage;
      }

      return '';
    }

    focusFirstInvalidField() {
      if (this.needsFile && !this.getPendingFile() && !this.existingFileValue) {
        (this.recordStartButton || this.fileInput)?.focus();
        return;
      }

      if (this.needsBrief && !this.briefInput?.value?.trim() && !this.existingBriefValue) {
        this.briefInput?.focus();
      }
    }

    showMessage(message, type) {
      if (!this.messageElement) return;

      this.messageElement.textContent = message;
      this.messageElement.hidden = false;
      this.messageElement.classList.remove('is-error', 'is-success');
      this.messageElement.classList.add(type === 'success' ? 'is-success' : 'is-error');
    }

    hideMessage() {
      if (!this.messageElement) return;

      this.messageElement.hidden = true;
      this.messageElement.textContent = '';
      this.messageElement.classList.remove('is-error', 'is-success');
    }

    setText(element, value) {
      if (element) element.textContent = value || '';
    }

    escapeHtml(value) {
      const div = document.createElement('div');
      div.textContent = value || '';
      return div.innerHTML;
    }
  }

  AudioKeepsakeCartPanel.flashMessage = null;
  AudioKeepsakeCartPanel.pendingRecordings = new Map();

  customElements.define('audio-keepsake-cart-panel', AudioKeepsakeCartPanel);
}
