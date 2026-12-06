/** The plain-language notice shown before setup. It's also kept under Settings. */
export function FirstRunNotice() {
  return (
    <div className="flex flex-col gap-3 leading-relaxed">
      <p>Everything stays on this computer. There's no account and no company on the other end.</p>
      <p>
        This app will hold a lot of personal details about the people you add. Treat it like a password manager: keep
        your computer locked, and keep the recovery code from setup somewhere safe.
      </p>
      <p>Only add people who have said yes. You'll be asked to confirm that for each person.</p>
      <p>
        In most states, including Arizona, data brokers don't have to remove you. Most will when asked, but listings
        often come back. People in states with a privacy law, like California or Texas, have more rights, but public
        records are exempt and listings come back there too. That's why the app keeps checking.
      </p>
      <p>
        The searching and form-filling is done by an AI you choose: Claude, ChatGPT, Gemini, a model on your own
        computer, or another. It runs on your own account, so it uses tokens; each setting shows roughly how much. That
        AI sees the details each search or form needs, and the pages it reads. A model on your computer keeps even that
        at home.
      </p>
      <p>
        Some steps need a person, like a phone call or a puzzle meant to stop bots. You'll get a message, and you can
        reply when it suits you.
      </p>
      <p>This isn't legal advice.</p>
    </div>
  );
}
