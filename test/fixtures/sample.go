package sample

// MaxSize is the maximum allowed size
const MaxSize = 100

var globalVar = "hello"

// Greeting says hello to someone
func Greeting(name string) string {
	return "Hello, " + name
}

func internal() {
	Greeting("world")
}

type UserId string

type Config struct {
	Host string
	Port int
}

func (c *Config) Validate() error {
	if c.Host == "" {
		return nil
	}
	return nil
}

func (c Config) Address() string {
	return c.Host
}

type Handler interface {
	ServeHTTP(w int, r int)
	Close() error
}

type Status int

const (
	Active   Status = iota
	Inactive
	Pending
)

// doStuff uses a config
func doStuff(cfg *Config) {
	cfg.Validate()
	addr := cfg.Address()
	_ = addr
}
