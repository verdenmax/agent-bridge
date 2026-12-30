"use strict";
// Guide: docs/components/clients.md. One client per authority. No DOM, credentials or retry policy.
function createAgentClient(dispatch){
  if(typeof dispatch!=="function")throw TypeError("Missing dispatcher");
  const invoke=async(op,args={},session,signal)=>{
    if(typeof op!=="string"||!op||!args||typeof args!=="object"||Array.isArray(args)||
      "op" in args||"session" in args)throw TypeError("Invalid agent call");
    return dispatch(session===undefined?{...args,op}:{...args,op,session},signal);
  };
  return Object.freeze({
    call:(op,args,signal)=>invoke(op,args,undefined,signal),
    session(id){
      if(typeof id!=="string"||!id)throw TypeError("Missing session");
      return Object.freeze({id,call:(op,args,signal)=>invoke(op,args,id,signal)});
    }
  });
}
if(typeof module!=="undefined"&&module.exports)module.exports={createAgentClient};
