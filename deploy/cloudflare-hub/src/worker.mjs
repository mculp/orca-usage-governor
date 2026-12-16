import { DurableObject } from 'cloudflare:workers';
import { authorizeHubRequest, createFeedHub, createSqliteStore } from './hub-core.mjs';

export class FeedHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.hub = createFeedHub(createSqliteStore(ctx.storage));
    });
  }

  fetch(request) {
    return this.hub.fetch(request);
  }
}

export default {
  fetch(request, env) {
    return authorizeHubRequest(request, env, (authorized) => env.FEED_HUB.getByName('feed').fetch(authorized));
  }
};
