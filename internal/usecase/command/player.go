package command

type CreatePlayerCommand struct {
	RequestID string
	ClientID  string
	UserID    string
	Name      string
}
