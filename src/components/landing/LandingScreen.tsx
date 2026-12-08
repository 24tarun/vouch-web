import Link from "next/link";
import { Bot, Camera, ReceiptText, Timer } from "lucide-react";
import { Button3DLink } from "@/components/ui/Button3D";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { BetaAccessForm } from "./BetaAccessForm";
import { TrafficLight } from "./TrafficLight";
import styles from "./LandingScreen.module.css";

const features = [
  {
    title: "Social verification",
    description: "Ask a friend to confirm your work with photo or video proof.",
    icon: Camera,
    color: "#f472b6",
  },
  {
    title: "AI voucher",
    description: "Have AI review your proof when a friend isn’t available.",
    icon: Bot,
    color: "#a78bfa",
  },
  {
    title: "Pomodoro timer",
    description: "Work through your tasks in timed focus sessions.",
    icon: Timer,
    color: "#22d3ee",
  },
  {
    title: "Failure-cost ledger",
    description: "Track missed tasks and the costs you agreed to.",
    icon: ReceiptText,
    color: "#f87171",
  },
];

export function LandingScreen({ beginHref }: { beginHref: "/login" | "/onboarding" }) {
  return (
    <>
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
      <link
        href="https://fonts.googleapis.com/css2?family=Cormorant:ital,wght@0,300;0,400;0,600;1,400&family=DM+Mono:wght@300;400;500&display=swap"
        rel="stylesheet"
      />

      <div className={styles.screen}>
        <header className={styles.header}>
          <span className={styles.wordmark}>Vouch</span>
          <div className={styles.signal} aria-hidden="true">
            <TrafficLight />
          </div>
        </header>

        <main className={styles.main}>
          <section className={styles.hero} aria-labelledby="landing-title">
            <h1 id="landing-title">
              A social to-do list<br />
              <em>with real stakes.</em>
            </h1>
            <p>Set a deadline, choose what’s at stake, and ask someone to vouch for your work.</p>
            <Button3DLink
              href={beginHref}
              variant="cyan"
              height={44}
              className={styles.begin}
            >
              Begin now
            </Button3DLink>
          </section>

          <ul className={styles.features} aria-label="Vouch features">
            {features.map(({ title, description, icon: Icon, color }) => (
              <li key={title} className={styles.feature}>
                <Icon size={20} color={color} aria-hidden="true" />
                <div>
                  <h2>{title}</h2>
                  <p>{description}</p>
                </div>
              </li>
            ))}
          </ul>
        </main>

        <footer className={styles.footer}>
          <Dialog>
            <DialogTrigger className={styles.footerLink}>Mobile beta</DialogTrigger>
            <DialogContent className={styles.betaDialog}>
              <DialogTitle className="sr-only">Mobile beta</DialogTitle>
              <DialogDescription className="sr-only">
                Request access to the iOS or Android beta.
              </DialogDescription>
              <BetaAccessForm />
            </DialogContent>
          </Dialog>
          <a className={styles.footerLink} href="mailto:tarun2k01@gmail.com">Contact</a>
          <Link className={styles.footerLink} href="/privacy-policy">Privacy</Link>
        </footer>
      </div>
    </>
  );
}
