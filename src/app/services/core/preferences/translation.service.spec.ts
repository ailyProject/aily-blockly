import type { HttpClient } from '@angular/common/http';
import {
  FakeMissingTranslationHandler,
  TranslateDefaultParser,
  TranslateFakeCompiler,
  TranslateFakeLoader,
  TranslateService,
  TranslateStore,
} from '@ngx-translate/core';
import type { ElectronService } from '@core/platform/public-api';
import { Subject } from 'rxjs';
import type { ConfigService } from './config.service';
import { TranslationService } from './translation.service';

describe('TranslationService language changes', () => {
  let service: TranslationService;
  let translator: TranslateService;
  let requests: Map<string, Subject<Record<string, string>>[]>;
  let config: { data: { selectedLanguage: string }; save: jasmine.Spy };

  beforeEach(() => {
    requests = new Map();
    const http = {
      get(url: string) {
        const catalog = new Subject<Record<string, string>>();
        const pending = requests.get(url) ?? [];
        pending.push(catalog);
        requests.set(url, pending);
        return catalog;
      },
    };
    config = { data: { selectedLanguage: 'en' }, save: jasmine.createSpy('save').and.resolveTo() };
    translator = new TranslateService(new TranslateStore(), new TranslateFakeLoader(),
      new TranslateFakeCompiler(), new TranslateDefaultParser(), new FakeMissingTranslationHandler(),
      true, false, false, 'en');
    service = new TranslationService(translator, http as unknown as HttpClient,
      config as unknown as ConfigService, {} as ElectronService);
  });

  function catalog(lang: string, index = 0) {
    return requests.get(`i18n/${lang}/${lang}.json`)![index];
  }

  function resolveCatalog(lang: string, value: string, index = 0) {
    const request = catalog(lang, index);
    request.next({ SAMPLE: value });
    request.complete();
  }

  it('keeps the latest received language when its catalog is available first', async () => {
    const changes: string[] = [];
    translator.onLangChange.subscribe(event => changes.push(event.lang));
    const older = service.setLanguage('ja', { persist: false });
    const newer = service.setLanguage('de', { persist: false });
    resolveCatalog('de', 'Hallo');
    await newer;
    resolveCatalog('ja', 'こんにちは');
    await older;

    expect(changes).toEqual(['de']);
    expect(translator.instant('SAMPLE')).toBe('Hallo');
    expect(config.data.selectedLanguage).toBe('de');
    expect(config.save).not.toHaveBeenCalled();
  });

  it('keeps the latest catalog if an older request for the same language fails', async () => {
    spyOn(console, 'error');
    const older = service.setLanguage('ja', { persist: false });
    const newer = service.setLanguage('ja', { persist: false });
    resolveCatalog('ja', 'こんにちは', 1);
    await newer;
    catalog('ja').error(new Error('older request failed'));
    await older;

    expect(translator.instant('SAMPLE')).toBe('こんにちは');
    expect(config.data.selectedLanguage).toBe('ja');
    expect(config.save).not.toHaveBeenCalled();
  });

  it('lets explicit settings changes save and propagate save failures', async () => {
    const older = service.setLanguage('ja', { persist: false });
    const selected = service.setLanguage('de');
    resolveCatalog('de', 'Hallo');
    await expectAsync(selected).toBeResolvedTo('de');
    resolveCatalog('ja', 'こんにちは');
    await older;
    expect(config.data.selectedLanguage).toBe('de');
    expect(config.save).toHaveBeenCalledTimes(1);

    const failure = new Error('save failed');
    config.save.and.rejectWith(failure);
    const unsaved = service.setLanguage('fr');
    resolveCatalog('fr', 'Bonjour');
    await expectAsync(unsaved).toBeRejectedWith(failure);
    expect(config.save).toHaveBeenCalledTimes(2);
  });
});
