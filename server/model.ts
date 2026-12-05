import type {AiId,AiReward} from '../src/ai-model.ts'
import type {Account, RatedRoom} from './accounts.ts'
import type {Listing} from '../src/collection.ts'
import type {Order, Player, State, Resolution} from '../src/model.ts'

export interface Login {
  user: string
  expires: number
  id?: string
  createdAt?: number
  absoluteExpiresAt?: number
  accountVersion?: number
}
export type Room = {ai?:{seed?:string;id:AiId;player:Player;reward?:AiReward;lossReward?:number;error?:string;failures?:number;retryAt?:number;drawReply?:string}; deadline?:number; drawOffer?:{by:Player; accepted:Player[]}; endReason?:string; finishedAt?:number;code: string; title: string; owner: string; password?: string; salt?: string;
  seats: Partial<Record<Player, string>>; state: State; journal: Order[][]; results: Resolution[];
  locked: Partial<Record<Player, Order[]>>; created: number} & RatedRoom
export interface LegacyDatabase {
  users: Account[];
  logins: Record<string, Login>;
  rooms: Room[];
  listings?: Listing[];
  [key: string]: unknown;
}
export interface Reply {status: number; value: unknown; headers?: Record<string, string>}
