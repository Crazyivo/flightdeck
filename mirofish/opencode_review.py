"""Replay one round of batched choices on a private OASIS Reddit platform.

OpenCode has already collected post / comment decisions in groups of 25.
No LLMAction, embeddings, Zep graph or HTTP server are needed here. The caller
owns the temporary working directory and removes it after the process exits.
"""
import asyncio
import json
import os
import sys
from contextlib import redirect_stdout
from importlib import import_module, util
from pathlib import Path
from types import ModuleType


def load_platform():
    """Use OASIS 0.2.5's actual platform without constructing LLM agents.

    OASIS imports the entire CAMEL agent stack from its package initializer,
    and its recommendation functions import Torch and transformers. This
    process uses only sign_up, create_post and create_comment. Resolve the
    recommendation functions lazily, leaving the installed wheel untouched.
    """
    if 'oasis' in sys.modules:
        return import_module('oasis.social_platform.platform').Platform
    spec = util.find_spec('oasis')
    sys.modules['oasis'] = util.module_from_spec(spec)
    name = 'oasis.social_platform.recsys'
    deferred = ModuleType(name)

    def lazy(key):
        def call(*args, **kwargs):
            return getattr(import_module(name), key)(*args, **kwargs)
        return call

    for key in ('rec_sys_personalized_twh', 'rec_sys_personalized_with_trace', 'rec_sys_random', 'rec_sys_reddit'):
        setattr(deferred, key, lazy(key))
    sys.modules[name] = deferred
    try:
        return import_module('oasis.social_platform.platform').Platform
    finally:
        del sys.modules[name]


async def simulate(people, directory):
    from app.services import OasisAgentProfile, SimulationManager, SimulationRunner
    from scripts.action_logger import PlatformActionLogger
    Platform = load_platform()

    # Keep this one-shot run separate from web simulations and their graph data.
    SimulationManager.SIMULATION_DATA_DIR = SimulationRunner.RUN_STATE_DIR = str(directory)
    manager = SimulationManager()
    state = manager.create_simulation('opencode', '', enable_twitter=False)
    logger = PlatformActionLogger('reddit', str(directory / state.simulation_id))
    platform = Platform(db_path=':memory:', recsys_type='reddit')
    posts = {}
    try:
        logger.log_round_start(1, 0)
        for item in people:
            agent = item['id']
            profile = OasisAgentProfile(
                user_id=agent, user_name=f'participant_{agent}', name=item['name'],
                bio=item['bio'], persona=item['bio'],
            ).to_reddit_format()
            signup = await platform.sign_up(agent, (profile['username'], profile['name'], profile['bio']))
            if not signup['success']:
                raise RuntimeError('OASIS sign-up failed')
            content = item['content']
            if item['reply']:
                post_id = posts[item['reply']]
                result = await platform.create_comment(agent, (post_id, content))
                action = 'CREATE_COMMENT'
            else:
                result = await platform.create_post(agent, content)
                post_id = posts[agent] = result['post_id']
                action = 'CREATE_POST'
            if not result['success']:
                raise RuntimeError('OASIS action failed')
            logger.log_action(1, agent, profile['name'], action, {
                'post_id': post_id, 'content': content, 'bio': profile['bio'],
                'stance': item['stance'], 'check': item['check'],
            })
        logger.log_round_end(1, len(people))
        logger.log_simulation_end(1, len(people))

        # Derive threads from actual platform relationships. Keep every post,
        # including posts that received no replies, and rank by discussion size.
        actions = {a.agent_id: a for a in SimulationRunner.get_all_actions(state.simulation_id, platform='reddit')}
        threads = platform.db.execute('''
            SELECT p.user_id, c.user_id, count(c.comment_id) OVER (PARTITION BY p.post_id) AS replies
            FROM post p LEFT JOIN comment c ON c.post_id = p.post_id
            ORDER BY replies DESC, p.post_id, c.comment_id
        ''')
        feed = []

        def entry(agent, parent=0, replies=0):
            a = actions[agent]
            args = a.action_args
            return dict(id=agent, name=a.agent_name, bio=args['bio'], content=args['content'],
                        stance=args['stance'], check=args['check'], reply=parent, replies=replies)

        previous = None
        for author, commenter, count in threads:
            if previous != author:
                feed.append(entry(author, replies=count))
                previous = author
            if commenter is not None:
                feed.append(entry(commenter, parent=author))
        if len(feed) != len(people):
            raise RuntimeError('Incomplete MiroFish feed')
        return {'engine': 'MiroFish / OASIS', 'people': feed}
    finally:
        platform.db.close()


if __name__ == '__main__':
    # FlightDeck 0.11.0 (2026-12-28): the bridge ships alongside the plugin.
    sys.path.insert(0, str(Path(sys.argv[1]).resolve(strict=True)))
    os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1')
    with redirect_stdout(sys.stderr):
        result = asyncio.run(simulate(json.load(sys.stdin), Path.cwd()))
    json.dump(result, sys.stdout, ensure_ascii=False)
