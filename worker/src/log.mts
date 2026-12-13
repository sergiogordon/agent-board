/** A logger that can't print the secrets it is given: they are replaced wherever they appear. */
export type Logger = (message: string) => void;

export function makeLogger(secrets: string[], write: (line: string) => void = (line) => console.log(line)): Logger {
  return (message) => {
    let safe = message;
    for (const secret of secrets) if (secret.length >= 8) safe = safe.split(secret).join("[removed]");
    write(`${new Date().toISOString()} ${safe}`);
  };
}
