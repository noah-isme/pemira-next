export type CandidateLiveStat = {
  id: number
  name: string
  votes: number
  percentage: number
  color: string
}

export type TPSLiveStatus = {
  id: string
  name: string
  votes: number
  note?: string
}

export type LiveSummary = {
  totalVoters: number
  votesIn: number
  onlineVotes: number
  tpsVotes: number
  tpsTotal: number
  lastUpdated: string
  statusLabel: string
  statusType: 'idle' | 'running' | 'closed' | 'final'
}

export type LiveLogEntry = {
  id: string
  timestamp: string
  message: string
}
