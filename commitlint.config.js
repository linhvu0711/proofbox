export default {
  extends: ["@commitlint/config-conventional"],
  // Dependabot bodies hold link lines over 100 characters, which
  // config-conventional rejects. .github/dependabot.yml sets this prefix.
  ignores: [(message) => message.startsWith("ci(deps): bump ")],
};
