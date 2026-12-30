import type { ReactNode } from "react";
import styles from "./TaskProgress.module.css";

type ProgressProps = {
  label: string;
  percent?: number | null;
};

export function ProgressTrack({ label, percent }: ProgressProps) {
  return <div className={styles.track} role="progressbar" aria-label={label} aria-valuenow={percent ?? undefined}>
    <span className={percent == null ? styles.indeterminate : styles.fill}
      style={percent == null ? undefined : { width: `${percent}%` }} />
  </div>;
}

export function TaskProgress({ label, percent, detail }: ProgressProps & { detail?: ReactNode }) {
  return <div className={styles.progress}>
    <div className={styles.caption}>
      <span><span aria-live="polite">{label}</span>{detail && <span className={styles.detail}> · {detail}</span>}</span>
      {percent != null && <span className={styles.percent}>{percent}%</span>}
    </div>
    <ProgressTrack label={label} percent={percent} />
  </div>;
}
