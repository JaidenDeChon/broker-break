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
        In most states, <strong>data brokers don't have to remove you.</strong> Most will when asked, but listings often
        reappear. People in states with a privacy law, like California or Texas, have more rights, but public records
        are exempt and listings reappear there too. That's why the app keeps checking.
      </p>
      <p>
        The agentic work (searching and form-filling) is done by an AI of your choosing: Claude, ChatGPT, Gemini,
        another provider, or a model on your own computer. You should've been asked to set this up during installation.
        It runs on your own account, so it uses tokens. Each setting shows roughly how much.
      </p>
      <p>
        Keep in mind that{" "}
        <strong>
          your chosen AI will see the full details of every person whose information it works to delete from the
          internet.
        </strong>{" "}
        This is where it would be worth stopping and finding another solution if you don't want OpenAI, Anthropic, or
        others having access to the data this app will work to have removed from data brokerage sites. A good local
        model is recommended whenever possible.
      </p>
      <p>
        Once it's turned on, it runs by itself. A site that only takes a phone call, or keeps a puzzle in the way, is
        tried another way or again later, and you can always see what happened.
      </p>
      <p>This isn't legal advice.</p>
    </div>
  );
}
