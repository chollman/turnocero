import { useTranslation } from "react-i18next";
import useAppUpdate from "../../hooks/useAppUpdate";
import styles from "./UpdateBanner.module.css";

// Aviso de "hay una versión nueva" tras un deploy con la app abierta. No
// recarga solo: el usuario elige cuándo (puede estar a mitad de un form).
export default function UpdateBanner() {
  const { t } = useTranslation();
  const { updateAvailable, reload, dismiss } = useAppUpdate();

  if (!updateAvailable) return null;

  return (
    <div
      className={styles.banner}
      role="status"
      aria-label={t("shared:appUpdate.aria")}
    >
      <div className={styles.body}>
        <strong className={styles.title}>{t("shared:appUpdate.title")}</strong>
        <p className={styles.text}>{t("shared:appUpdate.text")}</p>
      </div>
      <div className={styles.actions}>
        <button type="button" className={styles.ghost} onClick={dismiss}>
          {t("shared:appUpdate.later")}
        </button>
        <button type="button" className={styles.primary} onClick={reload}>
          {t("shared:appUpdate.reload")}
        </button>
      </div>
    </div>
  );
}
