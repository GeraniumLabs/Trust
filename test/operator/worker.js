// Forwards every request to Trust's Operator entrypoint, as an operator's control plane would.
export default {
  fetch(req, env) {
    return env.TRUST.fetch(req);
  },
};
