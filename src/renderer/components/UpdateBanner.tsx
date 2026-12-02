import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UpdateInfo } from '@shared/types';

const DISMISSED_KEY = 'dismissedUpdateVersion';
const RECHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;

function readDismissed(): string | null {
  try {
    return localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

export function UpdateBanner() {
  const { t } = useTranslation();
  const [update, setUpdate] = useState<UpdateInfo | null>(null);

  useEffect(() => {
    const check = () => {
      void window.api.checkForUpdate().then((info) => {
        if (info && info.version !== readDismissed()) setUpdate(info);
      });
    };
    check();
    const timer = setInterval(check, RECHECK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, []);

  if (!update) return null;

  function dismiss() {
    try {
      localStorage.setItem(DISMISSED_KEY, update?.version ?? '');
    } catch {
      // ohne Speicher gilt der Hinweis nur bis zum nächsten Start
    }
    setUpdate(null);
  }

  return (
    <div className="update-banner" role="status">
      <span>{t('update.available', { version: update.version })}</span>
      <div className="update-banner__actions">
        <button type="button" className="button button--primary" onClick={() => void window.api.openDownloadPage()}>
          {t('update.download')}
        </button>
        <button type="button" className="button button--ghost" onClick={dismiss}>
          {t('update.later')}
        </button>
      </div>
    </div>
  );
}
